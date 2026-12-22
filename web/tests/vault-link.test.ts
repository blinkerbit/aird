// Guest links of Encrypted storage, both ends: the fragment Files makes
// (apps/files/vault/share.ts) opens on the guest page (public/vault/link.ts),
// with and without a password, and changes to it are refused.
import { describe, expect, it } from 'vitest';
import { b64u } from '../src/lib/e2ee/crypto/bytes';
import { linkFragment, type LinkNote } from '../src/apps/files/vault/share';
import { openNote, parseFragment, setArgon2ParamsForTests, unlockWithPassword } from '../src/public/vault/link';

const SHARE = 'Q'.repeat(22);
const FILE = 'F'.repeat(22);
const THUMB = 'T'.repeat(22);
const FAST = { m: 256, t: 1, p: 1 };

function key(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

describe('guest link format v1', () => {
  it('a whole-folder link opens with the key after k=', async () => {
    const folderKey = key();
    const note: LinkNote = { v: 1, owner: 'ann', folder: 'root', name: '' };
    const fragment = await linkFragment(SHARE, folderKey, note);
    expect(fragment).toMatch(/^k=[A-Za-z0-9_-]+&n=[A-Za-z0-9_-]+$/);
    const parts = parseFragment(`#${fragment}`);
    expect(parts.key && b64u(parts.key)).toBe(b64u(folderKey));
    const opened = await openNote(parts.key as Uint8Array, SHARE, parts.note);
    expect(opened).toMatchObject({ owner: 'ann', folder: 'root', name: '', files: null });
  });

  it('a chosen-files link carries each file key in its note', async () => {
    const fileKey = key();
    const thumbKey = key();
    const note: LinkNote = {
      v: 1,
      owner: 'ann',
      folder: 'G'.repeat(22),
      name: 'Taxes',
      files: [{ id: FILE, name: 'return.pdf', type: 'application/pdf', size: 1234, key: b64u(fileKey), thumb: { id: THUMB, key: b64u(thumbKey) } }],
    };
    const linkKey = key();
    const parts = parseFragment(`#${await linkFragment(SHARE, linkKey, note)}`);
    const opened = await openNote(parts.key as Uint8Array, SHARE, parts.note);
    expect(opened.files).toHaveLength(1);
    const [file] = opened.files ?? [];
    expect(file).toMatchObject({ id: FILE, name: 'return.pdf', type: 'application/pdf', size: 1234 });
    expect(b64u(file?.key ?? new Uint8Array())).toBe(b64u(fileKey));
    expect(file?.thumb?.id).toBe(THUMB);
    expect(b64u(file?.thumb?.key ?? new Uint8Array())).toBe(b64u(thumbKey));
  });

  it('a note opens only under its own share id', async () => {
    const folderKey = key();
    const parts = parseFragment(`#${await linkFragment(SHARE, folderKey, { v: 1, owner: 'ann', folder: 'root', name: '' })}`);
    await expect(openNote(folderKey, 'R'.repeat(22), parts.note)).rejects.toThrow();
  });

  it('a password link keeps the key out of the link until the password is given', async () => {
    setArgon2ParamsForTests(FAST);
    try {
      const folderKey = key();
      const fragment = await linkFragment(SHARE, folderKey, { v: 1, owner: 'ann', folder: 'root', name: '' }, 'correct horse', FAST);
      expect(fragment.startsWith('p=')).toBe(true);
      expect(fragment).not.toContain(b64u(folderKey));
      const parts = parseFragment(`#${fragment}`);
      expect(parts.key).toBeNull();
      if (!parts.lock) throw new Error('no lock');
      await expect(unlockWithPassword(parts.lock, 'wrong', SHARE)).rejects.toThrow();
      const unlocked = await unlockWithPassword(parts.lock, 'correct horse', SHARE);
      expect(b64u(unlocked)).toBe(b64u(folderKey));
      expect((await openNote(unlocked, SHARE, parts.note)).owner).toBe('ann');
    } finally {
      setArgon2ParamsForTests(null);
    }
  }, 30_000);
});
