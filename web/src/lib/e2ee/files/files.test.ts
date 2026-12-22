// The file object (format §7): round trips, any range, slices for the ranged
// uploader, and the failures: a cut, reordered, extended or changed file, a
// wrong container key. With the file key itself (decipher, for chat). Then
// thumbnails and cleaned photos with a stand-in canvas.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importAesKey } from '../crypto/aead';
import { concat, equalBytes } from '../crypto/bytes';
import { testDrbg } from '../crypto/random';
import { decipher, decipherBlob, decryptBlob, decryptRange, fileKeyOf } from './decrypt';
import { encryptFile } from './encrypt';
import { cipherSizeOf, HEADER_BYTES, plainSizeOf, SEG, TAG } from './format';
import { cleanPhoto, makeThumb } from './image';

const rng = testDrbg('files.test');
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 251);
const containerKey = () => importAesKey(rng(32));

async function sealed(plain: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const file = encryptFile(new Blob([plain as Uint8Array<ArrayBuffer>]), key);
  return file.slice(0, file.size);
}

const fetchFrom = (bytes: Uint8Array) => (a: number, b: number) => Promise.resolve(bytes.slice(a, b + 1));

describe('encrypt and decrypt', () => {
  it('round-trips three segments with a short last one', async () => {
    const key = await containerKey();
    const plain = pattern(2 * SEG + 100);
    const cipher = await sealed(plain, key);
    expect(cipher).toHaveLength(HEADER_BYTES + plain.length + 3 * TAG);
    expect(cipher).toHaveLength(cipherSizeOf(plain.length));
    expect(plainSizeOf(cipher.length)).toBe(plain.length);
    const back = new Uint8Array(await (await decryptBlob(new Blob([cipher as Uint8Array<ArrayBuffer>]), key, 'application/x-test')).arrayBuffer());
    expect(equalBytes(back, plain)).toBe(true);
  });

  it('an empty file is one empty segment', async () => {
    const key = await containerKey();
    const cipher = await sealed(new Uint8Array(0), key);
    expect(cipher).toHaveLength(HEADER_BYTES + TAG);
    expect(plainSizeOf(cipher.length)).toBe(0);
    expect((await decryptBlob(new Blob([cipher as Uint8Array<ArrayBuffer>]), key)).size).toBe(0);
  });

  it('reads any range by fetching only the segments it needs', async () => {
    const key = await containerKey();
    const plain = pattern(2 * SEG + 100);
    const cipher = await sealed(plain, key);
    const asked: [number, number][] = [];
    const fetch = (a: number, b: number) => {
      asked.push([a, b]);
      return Promise.resolve(cipher.slice(a, b + 1));
    };
    for (const [a, b] of [[0, 0], [10, 20], [SEG - 1, SEG], [SEG + 5, 2 * SEG + 99], [2 * SEG + 50, 10 ** 9], [0, 2 * SEG + 99]] as const) {
      const got = await decryptRange(fetch, cipher.length, key, a, b);
      expect(equalBytes(got, plain.slice(a, Math.min(b, plain.length - 1) + 1))).toBe(true);
    }
    // The middle segment alone: header once (cached), then just segment 1.
    asked.length = 0;
    await decryptRange(fetch, cipher.length, key, SEG + 1, SEG + 2);
    expect(asked).toEqual([[HEADER_BYTES + (SEG + TAG), HEADER_BYTES + 2 * (SEG + TAG) - 1]]);
    expect(await decryptRange(fetch, cipher.length, key, 5, 2)).toHaveLength(0);
  });

  it('slices in any chunking give the same ciphertext', async () => {
    const key = await containerKey();
    const plain = pattern(SEG + 7);
    const file = encryptFile(new Blob([plain]), key);
    const whole = await file.slice(0, file.size);
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < file.size; at += 30_001) chunks.push(await file.slice(at, at + 30_001));
    expect(equalBytes(concat(...chunks), whole)).toBe(true);
    expect(equalBytes(await file.header, whole.slice(0, HEADER_BYTES))).toBe(true);
    // The file key can be taken out (sharing one file) and is the one in the header.
    const exported = new Uint8Array(await crypto.subtle.exportKey('raw', await file.fileKey));
    const fromHeader = new Uint8Array(await crypto.subtle.exportKey('raw', await fileKeyOf(whole.slice(0, HEADER_BYTES), key)));
    expect(equalBytes(exported, fromHeader)).toBe(true);
  });
});

describe('with the file key (decipher)', () => {
  it('reads ranges and the whole file, fetching the header once', async () => {
    const key = await containerKey();
    const plain = pattern(2 * SEG + 100);
    const cipher = await sealed(plain, key);
    const fileKey = await fileKeyOf(cipher.slice(0, HEADER_BYTES), key);
    const asked: [number, number][] = [];
    const fetch = (a: number, b: number) => {
      asked.push([a, b]);
      return Promise.resolve(cipher.slice(a, b + 1));
    };
    const read = decipher(fileKey, plain.length);
    for (const [a, b] of [[0, 0], [SEG - 1, SEG], [SEG + 5, 2 * SEG + 99], [2 * SEG + 50, 10 ** 9]] as const) {
      expect(equalBytes(await read(a, b, fetch), plain.slice(a, Math.min(b, plain.length - 1) + 1))).toBe(true);
    }
    expect(asked.filter(([a]) => a === 0)).toEqual([[0, HEADER_BYTES - 1]]);
    expect(await read(plain.length, plain.length + 5, fetch)).toHaveLength(0);
    const whole = await decipherBlob(cipher, fileKey, 'text/plain');
    expect(whole.type).toBe('text/plain');
    expect(equalBytes(new Uint8Array(await whole.arrayBuffer()), plain)).toBe(true);
    expect((await decipherBlob(new Blob([cipher as Uint8Array<ArrayBuffer>]), fileKey)).size).toBe(plain.length);
  });

  it('refuses a short range from the server, a changed byte, and asks for the header again after a failure', async () => {
    const key = await containerKey();
    const plain = pattern(SEG + 10);
    const cipher = await sealed(plain, key);
    const fileKey = await fileKeyOf(cipher.slice(0, HEADER_BYTES), key);
    await expect(decipher(fileKey, plain.length)(0, 5, (a, b) => Promise.resolve(cipher.slice(a, a === 0 && b === HEADER_BYTES - 1 ? b + 1 : b)))).rejects.toMatchObject({ code: 'bad_file' });
    const changed = cipher.slice();
    changed[HEADER_BYTES + 3]! ^= 1;
    await expect(decipher(fileKey, plain.length)(0, 5, fetchFrom(changed))).rejects.toThrow();
    await expect(decipherBlob(changed, fileKey)).rejects.toThrow();
    let fail = true;
    const flaky = (a: number, b: number) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('offline'));
      }
      return Promise.resolve(cipher.slice(a, b + 1));
    };
    const read = decipher(fileKey, plain.length);
    await expect(read(0, 5, flaky)).rejects.toThrow('offline');
    expect(equalBytes(await read(0, 5, flaky), plain.slice(0, 6))).toBe(true);
  });
});

describe('tampering fails', () => {
  async function three() {
    const key = await containerKey();
    const plain = pattern(2 * SEG + 100);
    return { key, plain, cipher: await sealed(plain, key) };
  }
  const stride = SEG + TAG;
  const segmentAt = (cipher: Uint8Array, i: number) => cipher.slice(HEADER_BYTES + i * stride, Math.min(cipher.length, HEADER_BYTES + (i + 1) * stride));
  const open = (cipher: Uint8Array, key: CryptoKey) => decryptBlob(new Blob([cipher as Uint8Array<ArrayBuffer>]), key);

  it('a file cut at a segment boundary', async () => {
    const { key, cipher } = await three();
    const cut = cipher.slice(0, HEADER_BYTES + 2 * stride);
    await expect(open(cut, key)).rejects.toMatchObject({ code: 'bad_file' });
    await expect(decryptRange(fetchFrom(cut), cut.length, key, 0, 10)).resolves.toHaveLength(11);
    await expect(decryptRange(fetchFrom(cut), cut.length, key, SEG + 1, SEG + 2)).rejects.toMatchObject({ code: 'bad_file' });
  });

  it('a file cut inside a segment', async () => {
    const { key, cipher } = await three();
    await expect(open(cipher.slice(0, cipher.length - 5), key)).rejects.toMatchObject({ code: 'bad_file' });
  });

  it('reordered segments', async () => {
    const { key, cipher } = await three();
    const swapped = concat(cipher.slice(0, HEADER_BYTES), segmentAt(cipher, 1), segmentAt(cipher, 0), segmentAt(cipher, 2));
    await expect(open(swapped, key)).rejects.toMatchObject({ code: 'bad_file' });
  });

  it('an extended file', async () => {
    const { key, cipher } = await three();
    const longer = concat(cipher.slice(0, HEADER_BYTES), segmentAt(cipher, 0), segmentAt(cipher, 1), segmentAt(cipher, 1), segmentAt(cipher, 2));
    await expect(open(longer, key)).rejects.toMatchObject({ code: 'bad_file' });
    const tail = concat(cipher, new Uint8Array(40));
    await expect(open(tail, key)).rejects.toMatchObject({ code: 'bad_file' });
  });

  it('a changed byte, header or the wrong container key', async () => {
    const { key, cipher } = await three();
    const flipped = cipher.slice();
    flipped[HEADER_BYTES + 100]! ^= 1;
    await expect(open(flipped, key)).rejects.toMatchObject({ code: 'bad_file' });
    const header = cipher.slice();
    header[20]! ^= 1; // the file id: the key no longer opens
    await expect(open(header, key)).rejects.toMatchObject({ code: 'no_key' });
    const reserved = cipher.slice();
    reserved[95] = 1;
    await expect(open(reserved, key)).rejects.toMatchObject({ code: 'bad_file' });
    const magic = cipher.slice();
    magic[0] = 0;
    await expect(open(magic, key)).rejects.toMatchObject({ code: 'bad_file' });
    await expect(open(cipher, await containerKey())).rejects.toMatchObject({ code: 'no_key' });
    expect(() => plainSizeOf(HEADER_BYTES + 3)).toThrow();
  });
});

describe('pictures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubCanvas(webp: boolean) {
    const drawn: { width: number; height: number }[] = [];
    class FakeCanvas {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {}
      getContext() {
        return { drawImage: (_image: unknown, _x: number, _y: number, width: number, height: number) => drawn.push({ width, height }), imageSmoothingQuality: 'low' };
      }
      convertToBlob({ type }: { type: string }) {
        return Promise.resolve(new Blob(['x'], { type: type === 'image/webp' && !webp ? 'image/png' : type }));
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    const bitmap = vi.fn(() => Promise.resolve({ width: 4000, height: 3000, close: () => undefined }));
    vi.stubGlobal('createImageBitmap', bitmap);
    return { drawn, bitmap };
  }

  it('a thumbnail is at most 320 px, upright, WebP where it really is WebP', async () => {
    const { drawn, bitmap } = stubCanvas(true);
    vi.resetModules();
    const image = await import('./image');
    const thumb = await image.makeThumb(new Blob(['p'], { type: 'image/jpeg' }));
    expect(thumb?.type).toBe('image/webp');
    expect(drawn.at(-1)).toEqual({ width: 320, height: 240 });
    expect(bitmap).toHaveBeenCalledWith(expect.any(Blob), { imageOrientation: 'from-image' });
    expect(await image.makeThumb(new Blob(['%PDF'], { type: 'application/pdf' }))).toBeNull();
  });

  it('falls back to JPEG when the browser hands back PNG for WebP', async () => {
    const { drawn } = stubCanvas(false);
    vi.resetModules();
    const image = await import('./image');
    const photo = await image.cleanPhoto(new Blob(['p'], { type: 'image/jpeg' }), 1600);
    expect(photo.type).toBe('image/jpeg');
    expect(drawn.at(-1)).toEqual({ width: 1600, height: 1200 });
  });

  it('never hands back the original when it cannot draw', async () => {
    await expect(cleanPhoto(new Blob(['x'], { type: 'image/jpeg' }), 100)).rejects.toThrow();
    expect(await makeThumb(new Blob(['x'], { type: 'image/png' }))).toBeNull();
  });
});
