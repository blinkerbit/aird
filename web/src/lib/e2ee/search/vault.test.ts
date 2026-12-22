// Encrypted storage's part of the index: documents read back as index.ts put
// them (by id and by space), and the walk's progress, which no query finds
// and which goes with the index.
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, wipeStore } from '../store';
import { forgetSearchKeys, search } from './index';
import { readVaultWalk, vaultDoc, vaultDocsIn, writeVaultWalk } from './vault';

beforeEach(async () => {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  forgetSearchKeys();
  await wipeStore();
});

const doc = (id: string, space: string, text: string) => ({ id, space, kind: 'vault', title: id, text, at: 1, url: `/files/.aird-vault/${id}` });

describe('vault documents', () => {
  it('reads back what the index put, by id and by space', async () => {
    expect(await vaultDoc('vault:ann/root/a')).toBeNull();
    expect(await vaultDocsIn('vault:ann/root')).toEqual([]);
    await search.put(doc('vault:ann/root/a', 'vault:ann/root', 'a.txt\nquince'));
    await search.put(doc('vault:ann/root/b', 'vault:ann/root', 'b.txt'));
    await search.put(doc('vault:ann/X/c', 'vault:ann/X', 'c.txt'));
    expect(await vaultDoc('vault:ann/root/a')).toMatchObject({ id: 'vault:ann/root/a', text: 'a.txt\nquince', url: '/files/.aird-vault/vault:ann/root/a' });
    expect(await vaultDoc('vault:ann/root/z')).toBeNull();
    expect((await vaultDocsIn('vault:ann/root')).map((found) => found.id).sort((a, b) => a.localeCompare(b))).toEqual(['vault:ann/root/a', 'vault:ann/root/b']);
    await search.remove('vault:ann/root/a');
    expect(await vaultDoc('vault:ann/root/a')).toBeNull();
  });
});

describe('the walk progress', () => {
  it('is kept sealed, never found by a query, and goes with the index', async () => {
    // No keys yet: nothing was ever put here, so there is nothing to remember.
    expect(await writeVaultWalk({ v: 1 })).toBe(false);
    expect(await readVaultWalk()).toBeNull();
    await search.put(doc('vault:ann/root/a', 'vault:ann/root', 'a.txt'));
    const progress = { v: 1, user: 'ann', folders: { 'ann/root': { rev: 3 } } };
    expect(await writeVaultWalk(progress)).toBe(true);
    expect(await readVaultWalk()).toEqual(progress);
    // Sealed: the store holds no folder names or revs in the clear.
    const entries = await (await db()).getAll('search');
    const raw = JSON.stringify(entries);
    expect(raw).not.toContain('ann/root');
    expect(raw).not.toContain('folders');
    // No tokens, so no query reaches it; and it is no document's space.
    expect(entries.filter((entry) => entry.toks.length === 0)).toHaveLength(1);
    expect(await search.query('folders rev')).toEqual([]);
    await search.removeSpace('vault:ann/root');
    expect(await vaultDocsIn('vault:ann/root')).toEqual([]);
    expect(await readVaultWalk()).toEqual(progress);
    await search.clear();
    expect(await readVaultWalk()).toBeNull();
  });
});
