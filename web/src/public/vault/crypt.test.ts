// Reading encrypted objects on the guest page: a whole folder's manifest and
// its container keys, and ranges of a file opened with its own key.
import { describe, expect, it } from 'vitest';
import { importAesKey } from '@lib/e2ee/crypto/aead';
import { b64u } from '@lib/e2ee/crypto/bytes';
import { bytesOf, makeObject, newKey, sealManifest } from './fakes';
import { CipherObject, containerKeyOf, CryptError, keyFor, openManifest, readRange, type FetchCipher, type FileEntry } from './crypt';

function fetcherOf(cipher: Uint8Array, asked: [number, number][] = []): FetchCipher {
  return (a, b) => {
    asked.push([a, b]);
    return Promise.resolve(cipher.slice(a, b + 1));
  };
}

describe('a whole-folder manifest', () => {
  it('opens with the folder key, for its owner and folder only', async () => {
    const folderKey = newKey();
    const manifest = { v: 1, folder: 'F'.repeat(22), parent: 'root', name: 'Taxes', rev: 3, entries: { ['O'.repeat(22)]: { kind: 'file', name: 'a.txt', size: 3 } }, keys: [] };
    const box = await sealManifest(folderKey, 'ana', 'F'.repeat(22), manifest);
    const opened = await openManifest(folderKey, 'ana', 'F'.repeat(22), box);
    expect(opened.name).toBe('Taxes');
    expect(opened.gen).toBe(0);
    expect(Object.keys(opened.entries)).toEqual(['O'.repeat(22)]);
    await expect(openManifest(newKey(), 'ana', 'F'.repeat(22), box)).rejects.toBeInstanceOf(CryptError);
    await expect(openManifest(folderKey, 'bob', 'F'.repeat(22), box)).rejects.toBeInstanceOf(CryptError);
    await expect(openManifest(folderKey, 'ana', 'root', box)).rejects.toBeInstanceOf(CryptError);
    // Extra fields beside the box (a key sealed for members) are fine.
    await expect(openManifest(folderKey, 'ana', 'F'.repeat(22), { ...box, fk: 'sealed' })).resolves.toMatchObject({ name: 'Taxes' });
  });

  it('picks an older key for files made before the folder was locked again', () => {
    const now = newKey();
    const older = newKey();
    const manifest = { folder: 'root', name: '', gen: 2, entries: {}, keys: [{ epoch: 1, key: b64u(older) }] };
    const file = (kg?: number): FileEntry => ({ kind: 'file', name: 'x', ...(kg === undefined ? {} : { kg }) });
    expect(containerKeyOf(manifest, file(), now)).toBe(now);
    expect(containerKeyOf(manifest, file(2), now)).toBe(now);
    expect(containerKeyOf(manifest, file(1), now)).toEqual(older);
    expect(containerKeyOf(manifest, file(0), now)).toBeNull();
  });

  it('reads a file with its container key, any range', async () => {
    const folderKey = newKey();
    const plain = bytesOf(5000);
    const { cipher } = await makeObject(plain, folderKey, 1024);
    const object = new CipherObject(fetcherOf(cipher), cipher.length, { container: await keyFor(folderKey) });
    expect(await object.plainSize()).toBe(5000);
    expect(await object.read(1000, 2100)).toEqual(plain.slice(1000, 2101));
    expect(await object.read(4990, 99999)).toEqual(plain.slice(4990));
  });

  it('fails a file opened with the wrong key', async () => {
    const { cipher } = await makeObject(bytesOf(100), newKey(), 1024);
    const object = new CipherObject(fetcherOf(cipher), cipher.length, { container: await keyFor(newKey()) });
    await expect(object.read(0, 10)).rejects.toThrow();
  });
});

describe('a file opened with its own key (selected-files links)', () => {
  it('reads ranges across segment boundaries, fetching only what covers them', async () => {
    const plain = bytesOf(10_000, 3);
    const { cipher, fileKey } = await makeObject(plain, newKey(), 1024);
    const key = await importAesKey(fileKey, ['decrypt']);
    const asked: [number, number][] = [];
    const fetchCipher = fetcherOf(cipher, asked);
    expect(await readRange(fetchCipher, cipher.length, key, 0, 0)).toEqual(plain.slice(0, 1));
    expect(await readRange(fetchCipher, cipher.length, key, 1023, 1024)).toEqual(plain.slice(1023, 1025));
    expect(await readRange(fetchCipher, cipher.length, key, 3000, 7000)).toEqual(plain.slice(3000, 7001));
    expect(await readRange(fetchCipher, cipher.length, key, 9990, 10_500)).toEqual(plain.slice(9990));
    expect(await readRange(fetchCipher, cipher.length, key, 20_000, 20_001)).toEqual(new Uint8Array(0));
    // The header once; then only the segments each range needs (1040 bytes each with the tag).
    expect(asked.filter(([a, b]) => a === 0 && b === 95)).toHaveLength(1);
    expect(asked).toContainEqual([96 + 2 * 1040, 96 + 7 * 1040 - 1]);
  });

  it('reads a whole file in parts, and an empty one', async () => {
    const plain = bytesOf(3000);
    const { cipher, fileKey } = await makeObject(plain, newKey(), 1024);
    const object = new CipherObject(fetcherOf(cipher), cipher.length, { file: await importAesKey(fileKey, ['decrypt']) });
    const parts: Uint8Array[] = [];
    await object.readAll((part) => {
      parts.push(part);
    });
    expect(new Uint8Array(await new Blob(parts as Uint8Array<ArrayBuffer>[]).arrayBuffer())).toEqual(plain);
    const limited: Uint8Array[] = [];
    await object.readAll(
      (part) => {
        limited.push(part);
      },
      { limit: 1500 },
    );
    expect(limited.reduce((sum, part) => sum + part.length, 0)).toBe(1500);

    const empty = await makeObject(new Uint8Array(0), newKey(), 1024);
    const nothing = new CipherObject(fetcherOf(empty.cipher), empty.cipher.length, { file: await importAesKey(empty.fileKey, ['decrypt']) });
    expect(await nothing.plainSize()).toBe(0);
  });

  it('fails a cut or changed file instead of giving wrong bytes', async () => {
    const plain = bytesOf(3000);
    const { cipher, fileKey } = await makeObject(plain, newKey(), 1024);
    const key = await importAesKey(fileKey, ['decrypt']);
    // Cut after two whole segments: the second now sits at the end without the last-segment flag.
    const cut = cipher.slice(0, 96 + 2 * 1040);
    await expect(new CipherObject(fetcherOf(cut), cut.length, { file: key }).read(0, 2047)).rejects.toThrow();
    const changed = cipher.slice();
    changed[200] = (changed[200] ?? 0) ^ 1;
    await expect(new CipherObject(fetcherOf(changed), changed.length, { file: key }).read(0, 10)).rejects.toThrow();
  });
});
