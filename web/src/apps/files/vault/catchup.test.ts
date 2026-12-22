// This device's search catches up with Encrypted storage: files uploaded on
// another device go in by name and (text, PDFs) by their words; progress is
// kept per device and resumes; caps; a hidden tab waits; folders shared with
// the person; renames and deletes elsewhere; a file opened here. Against a
// fake vault API and fake key spaces, with real crypto and the real index.
import { signal } from '@preact/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import { forgetSearchKeys, search } from '@lib/e2ee/search';
import { wipeStore } from '@lib/e2ee/store';
import type { WalkReport } from './catchup';
import type { Change, FileEntry, Manifest } from './model';

interface Folder {
  rev: number;
  manifest: { v: 1; iv: string; ct: string; fk?: string };
  parent: string | null;
  key?: string;
}

const fake = vi.hoisted(() => ({
  me: { user: { username: 'ann' }, flags: { e2ee: true } },
  folders: new Map<string, Folder>(),
  objects: new Map<string, Uint8Array>(),
  sealed: new Map<string, string>(),
  shared: [] as Record<string, unknown>[],
  gets: [] as string[],
  /** Object reads: url and the Range asked. */
  reads: [] as { url: string; range: string }[],
  /** Folders whose reads fail for a moment (a network error, not "not there"). */
  broken: new Set<string>(),
  pdfs: 0,
}));
const state = signal('on');

function fail(reason: string): Error {
  return Object.assign(new Error(reason), { reason });
}

function keysRequest(method: string, path: string, json?: Record<string, unknown>): Promise<unknown> {
  if (method === 'GET') fake.gets.push(path);
  if (path === '/api/keys/vault-shared') return Promise.resolve({ folders: structuredClone(fake.shared) });
  const match = /^\/api\/keys\/vault\/([^/]+)\/([^/]+)$/.exec(path);
  if (!match) return Promise.reject(fail('not_found'));
  const id = `${decodeURIComponent(match[1] ?? '')}/${decodeURIComponent(match[2] ?? '')}`;
  const found = fake.folders.get(id);
  if (fake.broken.has(id)) return Promise.reject(new Error('network'));
  if (method === 'GET') return found ? Promise.resolve(structuredClone(found)) : Promise.reject(fail('not_found'));
  if (method === 'DELETE') {
    fake.folders.delete(id);
    return Promise.resolve({});
  }
  const baseRev = Number(json?.['baseRev']);
  if ((found?.rev ?? 0) !== baseRev) return Promise.reject(fail('stale_rev'));
  const parent = (json?.['parent'] as string | undefined) ?? found?.parent ?? null;
  const key = (json?.['key'] as string | undefined) ?? found?.key;
  fake.folders.set(id, { rev: baseRev + 1, manifest: json?.['manifest'] as Folder['manifest'], parent, ...(key ? { key } : {}) });
  return Promise.resolve({ rev: baseRev + 1 });
}

function space(name: string) {
  return {
    ensure: () => Promise.resolve(true),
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

function getObject(url: string, options: { headers?: Record<string, string> } = {}): Promise<Blob> {
  const bytes = fake.objects.get(url);
  if (!bytes) return Promise.reject(fail('not_found'));
  const range = options.headers?.['Range'] ?? '';
  fake.reads.push({ url, range });
  const match = /bytes=(\d+)-(\d+)/.exec(range);
  const part = match ? bytes.slice(Number(match[1]), Number(match[2]) + 1) : bytes.slice();
  return Promise.resolve(new Blob([part]));
}

vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useMe: () => fake.me }));
vi.mock('@kit/e2ee/lib', async () => {
  const lib = await import('@lib/e2ee/search');
  return { loadE2EE: () => Promise.resolve({ e2ee: { state }, keysRequest, space, search: lib.search }) };
});
vi.mock('@engine', () => ({ getEngine: () => ({ http: { get: getObject, request: () => Promise.resolve(undefined) } }) }));
// A PDF's text layer is the text of its bytes here (pdf.js 6: closed through its loading task).
vi.mock('pdfjs-dist/build/pdf.worker.mjs', () => ({}));
vi.mock('pdfjs-dist', () => ({
  getDocument: ({ data }: { data: Uint8Array }) => {
    fake.pdfs += 1;
    const loadingTask = { destroy: () => Promise.resolve(), promise: null as unknown };
    const doc = {
      numPages: 1,
      loadingTask,
      getPage: () => Promise.resolve({ getTextContent: () => Promise.resolve({ items: [{ str: new TextDecoder().decode(data) }] }) }),
    };
    loadingTask.promise = Promise.resolve(doc);
    return loadingTask;
  },
}));

const data = await import('./data');
const model = await import('./model');
const { FILE_CAP, PAGE_CAP, resetCatchUpForTests, startVaultCatchUp, walkVault } = await import('./catchup');
const { feedOnView, nameDoc, putDoc } = await import('./feed');
const { renameItem } = await import('./ops');

const quick = { hidden: () => false, idle: () => Promise.resolve(), sleep: () => Promise.resolve() };
const walk = (more: Parameters<typeof walkVault>[1] = {}) => walkVault(new AbortController().signal, { ...quick, ...more });
const ids = (hits: readonly { id: string }[]) => hits.map((hit) => hit.id);
const find = async (q: string) => search.query(q, { kinds: ['vault'] });

const fileEntry = (name: string, type: string, size: number): FileEntry => ({ kind: 'file', name, type, size, mtime: 1_765_000_000_000, thumb: null, text: false });

/** Encrypt bytes as the uploading device would, and keep them where the server would. */
async function putObject(owner: string, folder: string, key: Uint8Array, id: string, bytes: Uint8Array): Promise<void> {
  const encrypted = encryptFile(new Blob([bytes as Uint8Array<ArrayBuffer>]), await model.aesKey(key));
  fake.objects.set(data.objectUrl(owner, folder, id), await encrypted.slice(0, encrypted.size));
}

/** A file of ann's, uploaded on another device: in the folder list and on the server, not in this device's search. */
async function upload(folder: string, name: string, type: string, content: string | Uint8Array): Promise<string> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const view = await data.readFolder('ann', folder, { fresh: true });
  const id = model.newId();
  await putObject('ann', folder, view.key, id, bytes);
  await data.changeFolder(folder, model.addEntry(id, fileEntry(name, type, bytes.length)));
  return id;
}

/** A folder of bob's shared with ann: its key reaches her through fk (the folder's space). */
const bobs = new Map<string, { key: Uint8Array; manifest: Manifest; fk: string }>();
async function bobFolder(name: string, parent: string | null = null): Promise<string> {
  const id = model.newId();
  const key = model.newFolderKey();
  const fk = `FK${id}`;
  fake.sealed.set(`vault:bob/${id}|vault:key|${fk}`, b64u(key));
  bobs.set(id, { key, manifest: { ...model.emptyManifest(id, parent, name), rev: 1 }, fk });
  await writeBob(id);
  if (!parent) fake.shared.push({ owner: 'bob', folder: id, rev: 1, addedAt: 1 });
  return id;
}
async function writeBob(id: string, change?: Change): Promise<void> {
  const held = bobs.get(id)!;
  const rev = (fake.folders.get(`bob/${id}`)?.rev ?? 0) + 1;
  held.manifest = { ...(change ? change(held.manifest) : held.manifest), rev };
  fake.folders.set(`bob/${id}`, { rev, manifest: await model.sealManifest(held.key, 'bob', held.manifest, held.fk), parent: held.manifest.parent });
}
async function bobUpload(folder: string, name: string, content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content);
  const id = model.newId();
  await putObject('bob', folder, bobs.get(folder)!.key, id, bytes);
  await writeBob(folder, model.addEntry(id, fileEntry(name, 'text/plain', bytes.length)));
  return id;
}

beforeEach(async () => {
  resetCatchUpForTests();
  data.resetVaultForTests();
  forgetSearchKeys();
  await wipeStore();
  fake.me.flags['e2ee'] = true;
  state.value = 'on';
  fake.folders.clear();
  fake.objects.clear();
  fake.sealed.clear();
  fake.shared.length = 0;
  fake.gets.length = 0;
  fake.reads.length = 0;
  fake.broken.clear();
  fake.pdfs = 0;
  bobs.clear();
  await data.ensureRoot();
});

afterEach(() => {
  resetCatchUpForTests();
});

describe('the background walk', () => {
  it('puts every file in by name, and text files and PDFs by their words, subfolders too', async () => {
    const notes = await upload('root', 'quince-notes.txt', 'text/plain', 'Buy quince and loquat8080 on Friday');
    const pdf = await upload('root', 'medlar-report.pdf', 'application/pdf', '%PDF-1.4 medlar2025 sapodilla');
    const photo = await upload('root', 'kumquat-photo.png', 'image/png', new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
    const taxes = await data.makeFolder('root', 'Taxes');
    const receipt = await upload(taxes, 'receipt.md', 'text/markdown', 'tamarind999 paid');
    expect(await find('loquat8080')).toEqual([]);

    const report = await walk();
    expect(report).toMatchObject({ walked: 2, read: 3, named: 4, failed: 0, complete: true });
    const [hit] = await find('loquat8080');
    expect(hit).toMatchObject({ id: `vault:ann/root/${notes}`, title: 'quince-notes.txt', url: `/files/.aird-vault/root/${notes}` });
    expect(ids(await find('medlar2025'))).toEqual([`vault:ann/root/${pdf}`]);
    expect(fake.pdfs).toBe(1);
    // A picture: by its name only (nothing of it is read).
    expect(ids(await find('kumquat'))).toEqual([`vault:ann/root/${photo}`]);
    expect(fake.reads.some((read) => read.url.includes(photo))).toBe(false);
    expect(ids(await find('tamarind999'))).toEqual([`vault:ann/${taxes}/${receipt}`]);
  });

  it('remembers each folder on this device: a second walk reads nothing again, a new file is read next time', async () => {
    await upload('root', 'a.txt', 'text/plain', 'apricot111');
    const sub = await data.makeFolder('root', 'Sub');
    await upload(sub, 'b.txt', 'text/plain', 'bilberry222');
    expect(await walk()).toMatchObject({ walked: 2, read: 2 });
    const reads = fake.reads.length;

    data.resetVaultForTests(); // a new page load
    expect(await walk()).toMatchObject({ walked: 0, skipped: 2, read: 0, named: 0 });
    expect(fake.reads).toHaveLength(reads);

    const later = await upload(sub, 'c.txt', 'text/plain', 'cloudberry333');
    expect(await walk()).toMatchObject({ walked: 1, skipped: 1, read: 1 });
    expect(fake.reads.slice(reads).every((read) => read.url.includes(later))).toBe(true);
    expect(ids(await find('cloudberry333'))).toHaveLength(1);
  });

  it('starts over when the index was wiped (sign-out): the progress goes with it', async () => {
    await upload('root', 'a.txt', 'text/plain', 'apricot111');
    await walk();
    forgetSearchKeys();
    await wipeStore();
    expect(await find('apricot111')).toEqual([]);
    expect(await walk()).toMatchObject({ walked: 1, read: 1 });
    expect(ids(await find('apricot111'))).toHaveLength(1);
  });

  it('resumes a walk that was stopped, without reading a file twice', async () => {
    for (const n of [1, 2, 3]) await upload('root', `f${n}.txt`, 'text/plain', `fig${n}00 words`);
    const control = new AbortController();
    let reads = 0;
    const first = await walkVault(control.signal, {
      ...quick,
      sleep: () => {
        // Stopped after the first file (the tab closed).
        reads += 1;
        control.abort();
        return Promise.resolve();
      },
    });
    expect(first).toMatchObject({ read: 1, complete: false });
    expect(reads).toBe(1);
    const second = await walk();
    expect(second).toMatchObject({ walked: 1, read: 2 });
    // Each file's words were read once (after its header).
    const bodies = fake.reads.filter((read) => read.range.startsWith('bytes=96-')).map((read) => read.url);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(3);
    for (const n of [1, 2, 3]) expect(ids(await find(`fig${n}00`))).toHaveLength(1);
  });
});

describe('caps', () => {
  it('are 5 MB per file and 100 MB per page load', () => {
    expect(FILE_CAP).toBe(5 * 1024 * 1024);
    expect(PAGE_CAP).toBe(100 * 1024 * 1024);
  });

  it('a PDF over the file cap goes in by name only, and is not tried again', async () => {
    const big = await upload('root', 'big-plan.pdf', 'application/pdf', `%PDF-1.4 ${'x'.repeat(200)} guava42`);
    expect(await walk({ fileCap: 100 })).toMatchObject({ read: 0, named: 1 });
    expect(ids(await find('big-plan'))).toEqual([`vault:ann/root/${big}`]);
    expect(await find('guava42')).toEqual([]);
    expect(fake.reads).toEqual([]);
    expect(await walk({ fileCap: 100 })).toMatchObject({ walked: 0, skipped: 1 });
  });

  it('a text file gives its first megabyte, whatever its size', async () => {
    const text = `lychee77 ${'a '.repeat(600_000)} rambutan88`;
    await upload('root', 'long.log', 'text/plain', text);
    expect(await walk()).toMatchObject({ read: 1 });
    expect(ids(await find('lychee77'))).toHaveLength(1);
    expect(await find('rambutan88')).toEqual([]);
    const last = Math.max(...fake.reads.map((read) => Number(/-(\d+)$/.exec(read.range)?.[1] ?? 0)));
    expect(last).toBeLessThan(1_100_000);
  });

  it('stops reading words at the page-load budget; names still go in, and the next page load goes on', async () => {
    await upload('root', 'one.txt', 'text/plain', 'damson0001 xxxxxxxxxx');
    await upload('root', 'two.txt', 'text/plain', 'elder00002 xxxxxxxxxx');
    const page = { left: 30 };
    expect(await walk({ budget: page })).toMatchObject({ read: 1, named: 2 });
    expect(page.left).toBe(9);
    expect(ids(await find('two'))).toHaveLength(1);
    expect(ids(await find('one'))).toHaveLength(1);
    // Same page load: nothing left to read, the folder is still unfinished.
    expect(await walk({ budget: page })).toMatchObject({ walked: 1, read: 0 });
    // The next page load reads the other one (and not the first again).
    const before = fake.reads.length;
    expect(await walk({ budget: { left: 30 } })).toMatchObject({ walked: 1, read: 1 });
    expect(fake.reads.length - before).toBe(2);
    expect(ids(await find('damson0001'))).toHaveLength(1);
    expect(ids(await find('elder00002'))).toHaveLength(1);
    expect(await walk({ budget: { left: 30 } })).toMatchObject({ walked: 0, skipped: 1 });
  });
});

describe('a hidden tab', () => {
  it('waits, asking nothing of the server, and goes on once the tab is visible', async () => {
    await upload('root', 'a.txt', 'text/plain', 'apricot111');
    fake.gets.length = 0;
    let hidden = true;
    const waits: number[] = [];
    const report = await walkVault(new AbortController().signal, {
      hidden: () => hidden,
      idle: () => Promise.resolve(),
      sleep: () => {
        if (hidden) {
          waits.push(fake.gets.length + fake.reads.length);
          if (waits.length === 3) hidden = false;
        }
        return Promise.resolve();
      },
    });
    expect(waits).toEqual([0, 0, 0]);
    expect(report).toMatchObject({ read: 1, complete: true });
  });

  it('pauses between files while hidden, and stops when told', async () => {
    await upload('root', 'a.txt', 'text/plain', 'apricot111');
    await upload('root', 'b.txt', 'text/plain', 'bilberry222');
    const control = new AbortController();
    let hidden = false;
    let hiddenWaits = 0;
    const report = await walkVault(control.signal, {
      hidden: () => hidden,
      idle: () => Promise.resolve(),
      sleep: (ms) => {
        if (ms === 1_500) hidden = true; // hidden after the first file
        else if (hidden && ++hiddenWaits === 2) control.abort();
        return Promise.resolve();
      },
    });
    expect(report).toMatchObject({ read: 1, complete: false });
    expect(hiddenWaits).toBe(2);
  });
});

describe('folders shared with the person', () => {
  it('are walked with their subfolders, found under @owner, and leave search once no longer shared', async () => {
    const shared = await bobFolder('Bob plans');
    const plan = await bobUpload(shared, 'plan.txt', 'jackfruit5 for the trip');
    const inner = model.newId();
    // A subfolder of bob's, its key in the shared folder's entry.
    const innerKey = model.newFolderKey();
    bobs.set(inner, { key: innerKey, manifest: { ...model.emptyManifest(inner, shared, 'Inner'), rev: 1 }, fk: '' });
    fake.folders.set(`bob/${inner}`, { rev: 1, manifest: await model.sealManifest(innerKey, 'bob', bobs.get(inner)!.manifest), parent: shared });
    await writeBob(shared, model.addEntry(inner, { kind: 'folder', name: 'Inner', key: b64u(innerKey) }));
    const deep = await bobUpload(inner, 'deep.txt', 'kiwano66');

    expect(await walk()).toMatchObject({ read: 2, complete: true });
    const [hit] = await find('jackfruit5');
    expect(hit).toMatchObject({ id: `vault:bob/${shared}/${plan}`, url: `/files/.aird-vault/%40bob/${shared}/${plan}` });
    expect(ids(await find('kiwano66'))).toEqual([`vault:bob/${inner}/${deep}`]);

    // bob takes ann off: the folder is no longer listed nor readable.
    fake.shared.length = 0;
    fake.folders.delete(`bob/${shared}`);
    fake.folders.delete(`bob/${inner}`);
    data.resetVaultForTests();
    const after = await walk();
    expect(after.forgotten).toBe(2);
    expect(await find('jackfruit5')).toEqual([]);
    expect(await find('kiwano66')).toEqual([]);
  });

  it('a renamed or deleted file in a shared folder is put right', async () => {
    const shared = await bobFolder('Bob plans');
    const plan = await bobUpload(shared, 'plan.txt', 'jackfruit5');
    const old = await bobUpload(shared, 'old.txt', 'kiwano66');
    await walk();
    await writeBob(shared, model.renameEntry(plan, 'trip.txt'));
    await writeBob(shared, model.removeEntry(old));
    fake.shared[0] = { ...fake.shared[0], rev: 4 };
    const reads = fake.reads.length;
    expect(await walk()).toMatchObject({ walked: 1, read: 0, named: 1, dropped: 1 });
    expect(fake.reads).toHaveLength(reads);
    expect((await find('jackfruit5'))[0]).toMatchObject({ title: 'trip.txt' });
    expect(ids(await find('trip'))).toEqual([`vault:bob/${shared}/${plan}`]);
    expect(await find('kiwano66')).toEqual([]);
  });
});

describe('changes made on another device', () => {
  it('a renamed file takes its new name and keeps its words, unread; a deleted one leaves; so does a deleted folder', async () => {
    const plan = await upload('root', 'plan.txt', 'text/plain', 'jackfruit5 for the trip');
    const old = await upload('root', 'old.txt', 'text/plain', 'kiwano66');
    const gone = await data.makeFolder('root', 'Gone');
    await upload(gone, 'inside.txt', 'text/plain', 'longan777');
    await walk();
    expect(ids(await find('longan777'))).toHaveLength(1);

    await data.changeFolder('root', model.renameEntry(plan, 'trip-notes.txt'));
    await data.changeFolder('root', model.removeEntry(old));
    await data.changeFolder('root', model.removeEntry(gone));
    fake.folders.delete(`ann/${gone}`);
    data.resetVaultForTests();
    const reads = fake.reads.length;
    const report = await walk();
    expect(report).toMatchObject({ read: 0, named: 1, dropped: 1, forgotten: 1, complete: true });
    expect(fake.reads).toHaveLength(reads);
    expect((await find('jackfruit5'))[0]).toMatchObject({ title: 'trip-notes.txt' });
    expect(ids(await find('notes'))).toEqual([`vault:ann/root/${plan}`]);
    expect(await find('old')).toEqual([]);
    expect(await find('kiwano66')).toEqual([]);
    expect(await find('longan777')).toEqual([]);
  });

  it('a folder that fails to read for a moment keeps its documents', async () => {
    const sub = await data.makeFolder('root', 'Sub');
    await upload(sub, 'b.txt', 'text/plain', 'bilberry222');
    await walk();
    fake.broken.add(`ann/${sub}`);
    data.resetVaultForTests();
    expect(await walk()).toMatchObject({ complete: false, forgotten: 0 });
    expect(ids(await find('bilberry222'))).toHaveLength(1);
  });
});

describe('a file opened here', () => {
  it('goes into search with its words, once', async () => {
    const id = await upload('root', 'notes.txt', 'text/plain', 'quince loquat8080');
    const view = await data.readFolder('ann', 'root', { fresh: true });
    const entry = view.manifest.entries[id] as FileEntry;
    const plain = new Blob(['quince loquat8080'], { type: 'text/plain' });
    expect(await feedOnView(view, id, entry, plain)).toBe(true);
    expect((await find('loquat8080'))[0]).toMatchObject({ title: 'notes.txt', url: `/files/.aird-vault/root/${id}` });
    expect(await feedOnView(view, id, entry, plain)).toBe(false);
    // The walk then has nothing to read.
    expect(await walk()).toMatchObject({ read: 0 });
    expect(fake.reads).toEqual([]);
  });

  it('a picture gives nothing to read; a PDF its text layer', async () => {
    const pic = await upload('root', 'p.png', 'image/png', new Uint8Array([1, 2, 3]));
    const pdf = await upload('root', 'r.pdf', 'application/pdf', '%PDF medlar2025');
    const view = await data.readFolder('ann', 'root', { fresh: true });
    expect(await feedOnView(view, pic, view.manifest.entries[pic] as FileEntry, new Blob([new Uint8Array([1, 2, 3])]))).toBe(false);
    expect(await feedOnView(view, pdf, view.manifest.entries[pdf] as FileEntry, new Blob(['%PDF medlar2025']))).toBe(true);
    expect(ids(await find('medlar2025'))).toEqual([`vault:ann/root/${pdf}`]);
  });

  it('a folder shown while an upload puts the words does not undo them', async () => {
    const id = await upload('root', 'notes.txt', 'text/plain', 'quince loquat8080');
    const view = await data.readFolder('ann', 'root', { fresh: true });
    const entry = view.manifest.entries[id] as FileEntry;
    // The upload puts the words; the folder list, shown at the same moment, puts names.
    await Promise.all([putDoc(view, id, entry, 'quince loquat8080'), nameDoc(view, id, entry), nameDoc(view, id, entry)]);
    expect(ids(await find('loquat8080'))).toEqual([`vault:ann/root/${id}`]);
  });

  it('renamed here, it keeps its words', async () => {
    const id = await upload('root', 'notes.txt', 'text/plain', 'quince loquat8080');
    await walk();
    await renameItem('root', id, 'shopping.txt');
    expect((await find('loquat8080'))[0]).toMatchObject({ title: 'shopping.txt' });
    expect(ids(await find('shopping'))).toEqual([`vault:ann/root/${id}`]);
  });
});

describe('on this page', () => {
  const never = () => new Promise<void>(() => undefined);
  const timing = { ...quick, settleMs: 0, sleep: (ms: number) => (ms >= 60_000 ? never() : Promise.resolve()) };

  it('starts only with the flag on, once', () => {
    state.value = 'pending';
    fake.me.flags['e2ee'] = false;
    expect(startVaultCatchUp(timing)).toBe(false);
    fake.me.flags['e2ee'] = true;
    expect(startVaultCatchUp(timing)).toBe(true);
    expect(startVaultCatchUp(timing)).toBe(false);
  });

  it('waits for this device keys to be on, stops when they go, and walks again when they are back', async () => {
    await upload('root', 'a.txt', 'text/plain', 'apricot111');
    fake.gets.length = 0;
    state.value = 'pending';
    const walks: WalkReport[] = [];
    let idles = 0;
    const idle = () => {
      // Locked again just as the walk is about to read the first folder.
      idles += 1;
      if (idles === 2) state.value = 'locked';
      return Promise.resolve();
    };
    startVaultCatchUp({ ...timing, idle, onWalk: (report) => walks.push(report) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(walks).toEqual([]);
    expect(fake.gets).toEqual([]);
    state.value = 'on';
    await vi.waitFor(() => expect(walks).toHaveLength(1), { timeout: 10_000 });
    expect(walks[0]).toMatchObject({ read: 0, complete: false });
    expect(fake.gets.some((path) => path.startsWith('/api/keys/vault/'))).toBe(false);
    state.value = 'on';
    await vi.waitFor(() => expect(walks).toHaveLength(2), { timeout: 10_000 });
    expect(walks[1]).toMatchObject({ read: 1, complete: true });
    expect(ids(await find('apricot111'))).toHaveLength(1);
  });
});
