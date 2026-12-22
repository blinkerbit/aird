// Encrypted storage's folder lists, paths, re-keying and zips, against a fake
// vault API (docs/e2ee-api.md §1.3) and fake key spaces. The crypto is real.
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64u, fromB64u } from '@lib/e2ee/crypto/bytes';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import { decryptBlob } from '@lib/e2ee/files/decrypt';
import { t } from '@shell';
import type { FileEntry } from './model';

interface Folder {
  rev: number;
  manifest: { v: 1; iv: string; ct: string; fk?: string };
  parent: string | null;
  key?: string;
}

const fake = vi.hoisted(() => ({
  me: { user: { username: 'ann' }, flags: { e2ee: true } },
  state: {
    value: 'on',
    subscribe(fn: (value: string) => void): () => void {
      fn('on');
      return () => undefined;
    },
  },
  folders: new Map<string, Folder>(),
  members: new Map<string, string[]>(),
  puts: [] as { folder: string; baseRev: number; ok: boolean }[],
  /** Runs once before the next PUT is answered (another tab writing first). */
  before: null as null | (() => Promise<void>),
  objects: new Map<string, Uint8Array>(),
  sealed: new Map<string, string>(),
  shared: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  gets: [] as string[],
}));

function fail(reason: string): Error {
  return Object.assign(new Error(reason), { reason });
}

/** The answers that are only read back: shared with me, and the owner's links (as aird/next/keys/vault_handlers.py answers them). */
function listed(path: string): unknown {
  if (path === '/api/keys/vault-shared') return { folders: structuredClone(fake.shared) };
  if (path.startsWith('/api/keys/vault-shares?')) return { shares: structuredClone(fake.links) };
  return undefined;
}

async function keysRequest(method: string, path: string, json?: Record<string, unknown>): Promise<unknown> {
  if (method === 'GET') fake.gets.push(path);
  const answer = listed(path);
  if (answer) return answer;
  const match = /^\/api\/keys\/vault\/([^/]+)\/([^/]+)(\/members(?:\/([^/]+))?)?$/.exec(path);
  if (!match) throw fail('not_found');
  const id = `${decodeURIComponent(match[1] ?? '')}/${decodeURIComponent(match[2] ?? '')}`;
  if (match[3]) {
    const list = fake.members.get(id) ?? [];
    if (method === 'POST') fake.members.set(id, [...list, String(json?.['user'])]);
    if (method === 'DELETE') fake.members.set(id, list.filter((user) => user !== decodeURIComponent(match[4] ?? '')));
    return { owner: 'ann', members: fake.members.get(id) ?? [], space: `vault:${id}` };
  }
  const found = fake.folders.get(id);
  if (method === 'GET') {
    if (!found) throw fail('not_found');
    return structuredClone(found);
  }
  if (method === 'DELETE') {
    fake.folders.delete(id);
    return {};
  }
  if (fake.before) {
    const run = fake.before;
    fake.before = null;
    await run();
  }
  const now = fake.folders.get(id);
  const baseRev = Number(json?.['baseRev']);
  const ok = (now?.rev ?? 0) === baseRev;
  fake.puts.push({ folder: id, baseRev, ok });
  if (!ok) throw fail('stale_rev');
  const parent = (json?.['parent'] as string | undefined) ?? now?.parent ?? null;
  const key = (json?.['key'] as string | undefined) ?? now?.key;
  fake.folders.set(id, { rev: baseRev + 1, manifest: json?.['manifest'] as Folder['manifest'], parent, ...(key ? { key } : {}) });
  return { rev: baseRev + 1 };
}

function space(name: string) {
  return {
    ensure: () => Promise.resolve(true),
    refresh: () => Promise.resolve(),
    status: { peek: () => ({ waiting: [] }) },
    seal: (field: string, value: string) => {
      const sealed = `S${fake.sealed.size}`;
      fake.sealed.set(`${name}|${field}|${sealed}`, value);
      return Promise.resolve(sealed);
    },
    open: (field: string, sealed: string) => {
      const value = fake.sealed.get(`${name}|${field}|${sealed}`);
      return value === undefined ? Promise.reject(fail('no_key')) : Promise.resolve(value);
    },
  };
}

/** The engine's http.get for objects, with Range (the bytes tests put in fake.objects). */
function getObject(url: string, options: { headers?: Record<string, string> } = {}): Promise<Blob> {
  const bytes = fake.objects.get(url);
  if (!bytes) return Promise.reject(fail('not_found'));
  const match = /bytes=(\d+)-(\d+)/.exec(options.headers?.['Range'] ?? '');
  const part = match ? bytes.slice(Number(match[1]), Number(match[2]) + 1) : bytes.slice();
  return Promise.resolve(new Blob([part]));
}

vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => fake.me }));
const done = () => Promise.resolve();
vi.mock('@kit/e2ee/lib', () => ({
  loadE2EE: () =>
    Promise.resolve({
      e2ee: { state: fake.state },
      keysRequest,
      space,
      search: { put: done, remove: done, removeSpace: done, query: () => Promise.resolve([]) },
    }),
}));
vi.mock('@engine', () => ({ getEngine: () => ({ http: { get: getObject, request: () => Promise.resolve(undefined) } }) }));

const { changeFolder, ensureRoot, knownSharedName, listLinks, listSharedWithMe, loadFolder, folderSignal, makeFolder, objectUrl, readFolder, resetVaultForTests, sharedName } = await import('./data');
const model = await import('./model');
const { linkFileCount, rekeyed, unshareWith, shareWith } = await import('./share');
const { writeZip, memorySink } = await import('./zip');

const fileEntry = (name: string, more: Partial<FileEntry> = {}): FileEntry => ({
  kind: 'file',
  name,
  type: 'text/plain',
  size: 0,
  mtime: 1_765_000_000_000,
  thumb: null,
  text: false,
  ...more,
});

beforeEach(() => {
  resetVaultForTests();
  fake.folders.clear();
  fake.members.clear();
  fake.puts.length = 0;
  fake.objects.clear();
  fake.sealed.clear();
  fake.shared.length = 0;
  fake.links.length = 0;
  fake.gets.length = 0;
  fake.before = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const byName = (a: string, b: string) => a.localeCompare(b);

describe('paths', () => {
  it('reads and writes the places of Encrypted storage', () => {
    expect(model.vaultPlace('.aird-vault')).toEqual({ owner: '', folder: '', object: '' });
    expect(model.vaultPlace('.aird-vault/root')).toEqual({ owner: '', folder: 'root', object: '' });
    const id = model.newId();
    const object = model.newId();
    expect(model.vaultPlace(`.aird-vault/@bob/${id}/${object}`)).toEqual({ owner: 'bob', folder: id, object });
    expect(model.vaultPath({ owner: 'bob', folder: id, object })).toBe(`.aird-vault/@bob/${id}/${object}`);
    expect(model.vaultPath({ folder: 'root', object })).toBe(`.aird-vault/root/${object}`);
    expect(model.vaultPlace('Documents/x')).toBeNull();
    // Not ids: the top, never a guess.
    expect(model.vaultPlace('.aird-vault/../etc')).toEqual({ owner: '', folder: '', object: '' });
    expect(model.objectRel('root', object)).toBe(`.aird-vault/root/${object}.e2e`);
  });

  it('keeps names unique in a folder, case aside', () => {
    let manifest = model.emptyManifest('root', null, '');
    manifest = model.addEntry('A'.repeat(22), fileEntry('Report.pdf'))(manifest);
    manifest = model.addEntry('B'.repeat(22), fileEntry('report.pdf'))(manifest);
    manifest = model.addEntry('C'.repeat(22), fileEntry('report.pdf'))(manifest);
    expect(Object.values(manifest.entries).map((entry) => entry.name)).toEqual(['Report.pdf', 'report (2).pdf', 'report (3).pdf']);
    manifest = model.renameEntry('C'.repeat(22), 'a/b')(manifest);
    expect(manifest.entries['C'.repeat(22)]?.name).toBe('a_b');
  });
});

describe('folder lists', () => {
  it('seal and open, bound to their owner and folder', async () => {
    const key = model.newFolderKey();
    const manifest = model.addEntry('A'.repeat(22), fileEntry('a.txt'))(model.emptyManifest('root', null, ''));
    const box = await model.sealManifest(key, 'ann', manifest);
    expect(box.ct).not.toContain('a.txt');
    expect((await model.openManifest(key, 'ann', 'root', box)).entries['A'.repeat(22)]?.name).toBe('a.txt');
    await expect(model.openManifest(key, 'bob', 'root', box)).rejects.toThrow();
    await expect(model.openManifest(model.newFolderKey(), 'ann', 'root', box)).rejects.toThrow();
  });

  it('drops what a folder list should not hold', () => {
    const checked = model.checkManifest(
      { v: 1, folder: 'root', parent: '../x', name: 'n', rev: 2, entries: { bad: fileEntry('x'), ['A'.repeat(22)]: { kind: 'file', name: '' }, ['B'.repeat(22)]: { kind: 'folder', name: 'f', key: 'k' } } },
      'root',
    );
    expect(Object.keys(checked.entries)).toEqual(['B'.repeat(22)]);
    expect(checked.parent).toBeNull();
    expect(() => model.checkManifest({ v: 1, folder: 'other', entries: {} }, 'root')).toThrow();
  });

  it('makes the root once, its key sealed in the person own space', async () => {
    await ensureRoot();
    await ensureRoot();
    expect(fake.puts.filter((put) => put.ok)).toHaveLength(1);
    const root = fake.folders.get('ann/root');
    expect(root?.key).toBeTruthy();
    resetVaultForTests();
    await loadFolder('ann', 'root');
    const state = folderSignal('ann', 'root').value;
    expect(state.status).toBe('ready');
  });

  it('reads again, merges and sends again when another tab wrote first', async () => {
    await ensureRoot();
    const view = await readFolder('ann', 'root', { fresh: true });
    const theirs = model.newId();
    const mine = model.newId();
    fake.before = async () => {
      const next = { ...model.addEntry(theirs, fileEntry('theirs.txt'))(view.manifest), rev: 2 };
      const box = await model.sealManifest(view.key, 'ann', next);
      fake.folders.set('ann/root', { ...(fake.folders.get('ann/root') as Folder), rev: 2, manifest: box });
    };
    const saved = await changeFolder('root', model.addEntry(mine, fileEntry('mine.txt')));
    expect(fake.puts.slice(-2).map((put) => put.ok)).toEqual([false, true]);
    expect(saved.rev).toBe(3);
    expect(Object.keys(saved.manifest.entries).sort(byName)).toEqual([mine, theirs].sort(byName));
    resetVaultForTests();
    const again = await readFolder('ann', 'root', { fresh: true });
    expect(Object.values(again.manifest.entries).map((entry) => entry.name).sort(byName)).toEqual(['mine.txt', 'theirs.txt']);
  });

  it('opens a subfolder with the key in its parent entry', async () => {
    await ensureRoot();
    await readFolder('ann', 'root', { fresh: true });
    const id = await makeFolder('root', 'Taxes');
    expect(fake.folders.get(`ann/${id}`)?.parent).toBe('root');
    resetVaultForTests();
    const sub = await readFolder('ann', id, { fresh: true });
    expect(sub.manifest.name).toBe('Taxes');
    const root = await readFolder('ann', 'root');
    expect(root.manifest.entries[id]).toMatchObject({ kind: 'folder', name: 'Taxes' });
  });
});

describe('sharing with people', () => {
  it('re-keys on removal: new files get the new key, old files keep theirs, the parent entry drops prev', async () => {
    await ensureRoot();
    await readFolder('ann', 'root', { fresh: true });
    const id = await makeFolder('root', 'Shared');
    const before = await readFolder('ann', id, { fresh: true });
    const old = model.newId();
    await changeFolder(id, model.addEntry(old, fileEntry('old.txt')));
    await shareWith(id, 'bob');
    expect((await readFolder('ann', id, { fresh: true })).fk).toBeTruthy();
    await unshareWith(id, 'bob');
    resetVaultForTests();
    const after = await readFolder('ann', id, { fresh: true });
    expect(b64u(after.key)).not.toBe(b64u(before.key));
    expect(after.manifest.gen).toBe(1);
    expect(after.fk).toBeUndefined();
    const oldEntry = after.manifest.entries[old];
    if (oldEntry?.kind !== 'file') throw new Error('lost');
    expect(oldEntry.kg).toBe(0);
    expect(b64u(model.containerKeyOf(after.manifest, oldEntry, after.key))).toBe(b64u(before.key));
    expect(b64u(model.containerKeyOf(after.manifest, fileEntry('new.txt'), after.key))).toBe(b64u(after.key));
    const parentEntry = (await readFolder('ann', 'root', { fresh: true })).manifest.entries[id];
    expect(parentEntry).toEqual({ kind: 'folder', name: 'Shared', key: b64u(after.key) });
  });

  it('rekeyed keeps each generation once', () => {
    const one = model.newFolderKey();
    const two = model.newFolderKey();
    let manifest = model.addEntry('A'.repeat(22), fileEntry('a'))(model.emptyManifest('x'.repeat(22), 'root', 'X'));
    manifest = rekeyed(manifest, one);
    manifest = model.addEntry('B'.repeat(22), fileEntry('b'))(manifest);
    manifest = rekeyed(manifest, two);
    expect(manifest.gen).toBe(2);
    expect(manifest.keys.map((item) => item.epoch)).toEqual([0, 1]);
    expect(manifest.entries['A'.repeat(22)]).toMatchObject({ kg: 0 });
    expect(manifest.entries['B'.repeat(22)]).toMatchObject({ kg: 1 });
    expect(fromB64u(manifest.keys[1]?.key ?? '', 32)).toEqual(two);
  });
});

describe('shared with me', () => {
  /** A folder of bob's, shared with ann: its key sealed in its space as the box's fk. */
  async function bobsFolder(name: string, rev: number): Promise<string> {
    const id = 'B'.repeat(21) + String(rev);
    const key = model.newFolderKey();
    const fk = await space(`vault:bob/${id}`).seal('vault:key', b64u(key));
    const box = await model.sealManifest(key, 'bob', { ...model.emptyManifest(id, null, name), rev }, fk);
    fake.folders.set(`bob/${id}`, { rev, manifest: box, parent: null });
    return id;
  }

  it('lists the folders others shared, newest first, and opens each name once per rev', async () => {
    const holiday = await bobsFolder('Holiday', 1);
    fake.shared.push({ owner: 'bob', folder: holiday, space: `vault:bob/${holiday}`, role: 'reader', addedAt: 2, rev: 1, updatedAt: 2 }, { owner: 7, folder: 'x' });
    const rows = await listSharedWithMe();
    expect(rows).toEqual([{ owner: 'bob', folder: holiday, rev: 1, addedAt: 2 }]);
    const [row] = rows;
    if (!row) throw new Error('no row');
    expect(knownSharedName(row)).toBeNull();
    expect(await sharedName(row)).toBe('Holiday');
    expect(await sharedName(row)).toBe('Holiday');
    expect(fake.gets.filter((path) => path === `/api/keys/vault/bob/${holiday}`)).toHaveLength(1);
    expect(knownSharedName(row)).toBe('Holiday');
    // Renamed by bob: a new rev, read again.
    const view = await readFolder('bob', holiday);
    const renamed = await model.sealManifest(view.key, 'bob', { ...view.manifest, name: 'Holiday 2026', rev: 2 }, view.fk);
    fake.folders.set(`bob/${holiday}`, { rev: 2, manifest: renamed, parent: null });
    const next = { ...row, rev: 2 };
    expect(knownSharedName(next)).toBeNull();
    expect(await sharedName(next)).toBe('Holiday 2026');
    expect(fake.gets.filter((path) => path === `/api/keys/vault/bob/${holiday}`)).toHaveLength(2);
  });

  it('says nothing is shared when nothing is', async () => {
    expect(await listSharedWithMe()).toEqual([]);
  });
});

describe('zips made on this device', () => {
  it('streams decrypted files into a zip that unzips to the same bytes', async () => {
    const key = model.newFolderKey();
    const container = await model.aesKey(key);
    const big = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => (i * 31) & 0xff);
    const files = [
      { id: model.newId(), name: 'notes.txt', bytes: new TextEncoder().encode('hello vault') },
      { id: model.newId(), name: 'big.bin', bytes: big },
      { id: model.newId(), name: 'empty.txt', bytes: new Uint8Array(0) },
      { id: model.newId(), name: 'notes.txt', bytes: new TextEncoder().encode('second') },
    ];
    let manifest = model.emptyManifest('root', null, '');
    for (const file of files) {
      const encrypted = encryptFile(new Blob([file.bytes]), container);
      fake.objects.set(objectUrl('ann', 'root', file.id), await encrypted.slice(0, encrypted.size));
      manifest = { ...manifest, entries: { ...manifest.entries, [file.id]: fileEntry(file.name, { size: file.bytes.length }) } };
    }
    expect(objectUrl('ann', 'root', files[0]?.id ?? '')).toBe(`/files/.aird-vault/root/${files[0]?.id}.e2e?download=1`);
    const view = { owner: 'ann', folder: 'root', rev: 1, manifest, key, parent: null };
    const seen: number[] = [];
    const zip = await writeZip(
      files.map((file) => ({ view, id: file.id, entry: manifest.entries[file.id] as FileEntry, path: file.name })),
      memorySink(),
      (done) => seen.push(done),
    );
    const out = unzipSync(new Uint8Array(await (zip as Blob).arrayBuffer()));
    expect(Object.keys(out).sort(byName)).toEqual(['big.bin', 'empty.txt', 'notes (2).txt', 'notes.txt']);
    expect(strFromU8(out['notes.txt'] as Uint8Array)).toBe('hello vault');
    expect(strFromU8(out['notes (2).txt'] as Uint8Array)).toBe('second');
    const got = out['big.bin'] ?? new Uint8Array();
    expect(got).toHaveLength(big.length);
    expect(got.every((byte, i) => byte === big[i])).toBe(true);
    expect(out['empty.txt']?.length).toBe(0);
    expect(seen.at(-1)).toBe(big.length + 11 + 6);
  });

  it('fails rather than putting changed bytes in the zip', async () => {
    const key = model.newFolderKey();
    const id = model.newId();
    const encrypted = encryptFile(new Blob(['secret text']), await model.aesKey(key));
    const bytes = await encrypted.slice(0, encrypted.size);
    bytes[100] = (bytes[100] ?? 0) ^ 1;
    fake.objects.set(objectUrl('ann', 'root', id), bytes);
    const entry = fileEntry('a.txt', { size: 11 });
    const view = { owner: 'ann', folder: 'root', rev: 1, manifest: { ...model.emptyManifest('root', null, ''), entries: { [id]: entry } }, key, parent: null };
    await expect(writeZip([{ view, id, entry, path: 'a.txt' }], memorySink())).rejects.toThrow();
    // The same bytes, unchanged, decrypt.
    const intact = await encrypted.slice(0, encrypted.size);
    expect(await (await decryptBlob(new Blob([intact as Uint8Array<ArrayBuffer>]), await model.aesKey(key), 'text/plain')).text()).toBe('secret text');
  });
});

describe('guest links', () => {
  it('lists the owner links to a folder, so they can be turned off', async () => {
    const link = { id: 'L'.repeat(22), folderId: 'root', objects: ['O'.repeat(22)], expiresAt: null, revokedAt: null, createdAt: 1, opens: 2 };
    fake.links.push(link);
    await expect(listLinks('root')).resolves.toEqual([link]);
  });

  it('counts the files of a link, not their thumbnails', () => {
    const entries = { F1: fileEntry('photo.png', { thumb: 'T1' }), F2: fileEntry('notes.txt') };
    expect(linkFileCount(['F1', 'T1'], entries)).toBe(1);
    expect(linkFileCount(['F1', 'T1', 'F2'], entries)).toBe(2);
  });
});

describe('guest link words', () => {
  it('names the # of the link, not the number of files', () => {
    // '#' inside a plural is the count: the link's '#' stays outside it.
    expect(t('files.vault.linkFilesHint', { count: 1 })).toContain('this file, without signing in. The key is in the part after #,');
    expect(t('files.vault.linkFilesHint', { count: 3 })).toContain('these 3 files, without signing in. The key is in the part after #,');
    expect(t('files.vault.linkFolderHint')).toContain('after #,');
  });
});
