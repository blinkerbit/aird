// Guest links (format v1): reading the fragment as apps leave it, opening the
// note only with the right key and share id, and password links.
import { afterEach, describe, expect, it } from 'vitest';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { keyLink, newId, newKey, passwordLink, sealNote } from './fakes';
import { LinkError, openNote, parseFragment, setArgon2ParamsForTests, unlockWithPassword } from './link';

const WEAK = { m: 8, t: 1, p: 1 };
const SHARE = newId();
const NOTE = { v: 1, owner: 'ana', folder: 'root', name: 'Taxes 2026' };

function problem(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof LinkError ? error.problem : 'other';
  }
}

describe('the link fragment', () => {
  it('reads a key link', async () => {
    const key = newKey();
    const parts = parseFragment(await keyLink(key, SHARE, NOTE));
    expect(parts.key).toEqual(key);
    expect(parts.lock).toBeNull();
    expect(parts.note.iv).toHaveLength(12);
  });

  it('takes the fragment with or without #, in any order', async () => {
    const key = newKey();
    const n = await sealNote(key, SHARE, NOTE);
    const parts = parseFragment(`n=${n}&k=${b64u(key)}`);
    expect(parts.key).toEqual(key);
  });

  it('forgives what apps do to links: padding, the + / alphabet, percent-encoding, a full stop after it', async () => {
    const key = new Uint8Array(32).fill(0xfb);
    const n = await sealNote(key, SHARE, NOTE);
    const std = btoa(String.fromCharCode(...key));
    expect(std).toMatch(/[+/=]/);
    expect(parseFragment(`#k=${std}&n=${n}`).key).toEqual(key);
    expect(parseFragment(`#k=${encodeURIComponent(b64u(key))}&n=${n}.`).key).toEqual(key);
    expect(parseFragment(`#k=${b64u(key)}&n=${n.slice(0, 20)}%0A${n.slice(20)})`).key).toEqual(key);
  });

  it('calls a link without its key or note incomplete', async () => {
    const key = newKey();
    const n = await sealNote(key, SHARE, NOTE);
    expect(problem(() => parseFragment(''))).toBe('incomplete');
    expect(problem(() => parseFragment(`#n=${n}`))).toBe('incomplete');
    expect(problem(() => parseFragment(`#k=${b64u(key)}`))).toBe('incomplete');
    // Cut short by an app: the key loses its last characters.
    expect(problem(() => parseFragment(`#k=${b64u(key).slice(0, 30)}&n=${n}`))).toBe('incomplete');
    expect(problem(() => parseFragment(`#k=${b64u(key)}&n=${n.slice(0, 10)}`))).toBe('incomplete');
    expect(problem(() => parseFragment(`#k=not*b64u&n=${n}`))).toBe('incomplete');
    expect(problem(() => parseFragment(`#p=only.two&n=${n}`))).toBe('incomplete');
  });

  it('reads a password link, a full stop after it too', async () => {
    const link = await passwordLink(newKey(), SHARE, NOTE, 'pw', WEAK);
    const [p, n] = link.slice(1).split('&');
    const parts = parseFragment(`#${n}&${p}.`);
    expect(parts.key).toBeNull();
    expect(parts.lock?.salt).toHaveLength(16);
    expect(parts.lock?.sealed).toHaveLength(48);
    expect(parts.lock?.iv).toHaveLength(12);
  });
});

describe('the note', () => {
  it('opens with the link key and its share id only', async () => {
    const key = newKey();
    const parts = parseFragment(await keyLink(key, SHARE, NOTE));
    await expect(openNote(key, SHARE, parts.note)).resolves.toEqual({ owner: 'ana', folder: 'root', name: 'Taxes 2026', files: null });
    await expect(openNote(newKey(), SHARE, parts.note)).rejects.toMatchObject({ problem: 'incomplete' });
    // A note moved to another link doesn't open there.
    await expect(openNote(key, newId(), parts.note)).rejects.toMatchObject({ problem: 'incomplete' });
  });

  it('reads the files of a selected-files link', async () => {
    const key = newKey();
    const fileKey = newKey();
    const id = newId();
    const thumb = { id: newId(), key: b64u(newKey()) };
    const note = { ...NOTE, files: [{ id, name: 'a.pdf', type: 'application/pdf', size: 12, key: b64u(fileKey), thumb }] };
    const opened = await openNote(key, SHARE, parseFragment(await keyLink(key, SHARE, note)).note);
    expect(opened.files).toHaveLength(1);
    expect(opened.files?.[0]).toMatchObject({ id, name: 'a.pdf', size: 12, key: fileKey, thumb: { id: thumb.id } });
  });

  it('refuses a note with bad fields', async () => {
    const key = newKey();
    const open = async (note: unknown) => openNote(key, SHARE, parseFragment(await keyLink(key, SHARE, note)).note);
    await expect(open({ ...NOTE, v: 2 })).rejects.toBeInstanceOf(LinkError);
    await expect(open({ ...NOTE, folder: '../x' })).rejects.toBeInstanceOf(LinkError);
    await expect(open({ ...NOTE, files: [{ id: 'short', name: 'x', size: 1, key: b64u(newKey()) }] })).rejects.toBeInstanceOf(LinkError);
    await expect(open({ ...NOTE, files: [{ id: newId(), name: 'x', size: -1, key: b64u(newKey()) }] })).rejects.toBeInstanceOf(LinkError);
  });
});

describe('password links', () => {
  afterEach(() => setArgon2ParamsForTests(null));

  it('opens with the password and says so when it is wrong', async () => {
    setArgon2ParamsForTests(WEAK);
    const key = newKey();
    const parts = parseFragment(await passwordLink(key, SHARE, NOTE, 'correct horse', WEAK));
    const lock = parts.lock!;
    await expect(unlockWithPassword(lock, 'wrong', SHARE)).rejects.toMatchObject({ problem: 'password' });
    const unlocked = await unlockWithPassword(lock, 'correct horse', SHARE);
    expect(unlocked).toEqual(key);
    await expect(openNote(unlocked, SHARE, parts.note)).resolves.toMatchObject({ owner: 'ana' });
    // Bound to its link too.
    await expect(unlockWithPassword(lock, 'correct horse', newId())).rejects.toMatchObject({ problem: 'password' });
  });
});
