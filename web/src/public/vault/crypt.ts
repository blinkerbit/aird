// Reading encrypted objects on the guest page (format §7.1, §7.2): a folder's
// sealed manifest, and any plaintext range of a file, fetching only the
// segments that cover it. Every segment is checked, the last one by its
// position, so a cut or changed file fails instead of giving wrong bytes.
// A whole-folder link opens files with their container key (the folder key,
// or an older one from the manifest's `keys`); a selected-files link carries
// each file's own key.
import { aeadOpen, importAesKey } from '@lib/e2ee/crypto/aead';
import { concat, fromB64u, fromUtf8 } from '@lib/e2ee/crypto/bytes';
import { L } from '@lib/e2ee/crypto/label';
import { HEADER_BYTES, openFileKey, openSegment, parseHeader, segmentCount, TAG, type FileHeader } from '@lib/e2ee/files/format';

/** Ciphertext bytes [a, b] (inclusive, like HTTP Range). */
export type FetchCipher = (a: number, b: number) => Promise<Uint8Array>;

export interface FileEntry {
  readonly kind: 'file';
  readonly name: string;
  readonly type?: string;
  readonly size?: number;
  readonly mtime?: number;
  readonly thumb?: string | null;
  readonly text?: boolean;
  /** The key generation it was made under (default: the manifest's gen). */
  readonly kg?: number;
}

export interface FolderEntry {
  readonly kind: 'folder';
  readonly name: string;
}

export interface VaultManifest {
  readonly folder: string;
  readonly name: string;
  readonly gen: number;
  readonly entries: Readonly<Record<string, FileEntry | FolderEntry>>;
  readonly keys: readonly { readonly epoch: number; readonly key: string }[];
}

export class CryptError extends Error {
  constructor(message: string) {
    super(`vault: ${message}`);
    this.name = 'CryptError';
  }
}

/** A sealed manifest `{v:1, iv, ct, …}` opened with the folder key. */
export async function openManifest(folderKey: Uint8Array, owner: string, folder: string, box: unknown): Promise<VaultManifest> {
  const sealed = (box ?? {}) as Record<string, unknown>;
  let raw: unknown;
  try {
    if (sealed['v'] !== 1) throw new CryptError('unknown manifest box');
    const plain = await aeadOpen(folderKey, fromB64u(sealed['iv'], 12), fromB64u(sealed['ct']), L(`manifest|${owner}|${folder}`));
    raw = JSON.parse(fromUtf8(plain));
  } catch {
    throw new CryptError('the folder list does not open with this key');
  }
  const value = (raw ?? {}) as Record<string, unknown>;
  const entries = value['entries'];
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new CryptError('the folder list has no entries');
  const keys = Array.isArray(value['keys']) ? (value['keys'] as VaultManifest['keys']) : [];
  return {
    folder: typeof value['folder'] === 'string' ? value['folder'] : folder,
    name: typeof value['name'] === 'string' ? value['name'] : '',
    gen: typeof value['gen'] === 'number' ? value['gen'] : 0,
    entries: entries as VaultManifest['entries'],
    keys,
  };
}

/** The raw container key a file of the folder was made under, or null when the manifest lacks it. */
export function containerKeyOf(manifest: VaultManifest, entry: FileEntry, folderKey: Uint8Array): Uint8Array | null {
  if (entry.kg === undefined || entry.kg === manifest.gen) return folderKey;
  const older = manifest.keys.find((item) => item.epoch === entry.kg);
  if (!older || typeof older.key !== 'string') return null;
  try {
    return fromB64u(older.key, 32);
  } catch {
    return null;
  }
}

/** How a reader gets an object's file key once it has the header. */
export type KeySource = { readonly container: CryptoKey } | { readonly file: CryptoKey };

interface Opened {
  readonly header: FileHeader;
  readonly fileKey: CryptoKey;
  readonly count: number;
  readonly plainSize: number;
}

/** One encrypted object: its plaintext size and any range of it. Keep one per object (it caches the header). */
export class CipherObject {
  private opened: Promise<Opened> | null = null;

  constructor(
    readonly fetchCipher: FetchCipher,
    readonly cipherSize: number,
    private readonly keys: KeySource,
  ) {}

  open(): Promise<Opened> {
    this.opened ??= (async () => {
      const head = await this.fetchCipher(0, HEADER_BYTES - 1);
      const header = parseHeader(head);
      const fileKey = 'file' in this.keys ? this.keys.file : await openFileKey(header, this.keys.container);
      const count = segmentCount(this.cipherSize, header.segmentSize);
      return { header, fileKey, count, plainSize: this.cipherSize - HEADER_BYTES - TAG * count };
    })();
    this.opened.catch(() => {
      this.opened = null;
    });
    return this.opened;
  }

  async plainSize(): Promise<number> {
    return (await this.open()).plainSize;
  }

  /** The segment size, so whole reads go a whole number of segments at a time. */
  async segmentSize(): Promise<number> {
    return (await this.open()).header.segmentSize;
  }

  /** Plaintext bytes [a, b] (inclusive; b is clamped to the end). */
  async read(a: number, b: number): Promise<Uint8Array> {
    const { header, fileKey, count, plainSize } = await this.open();
    const S = header.segmentSize;
    const last = Math.min(b, plainSize - 1);
    if (!Number.isSafeInteger(a) || a < 0 || a > last) return new Uint8Array(0);
    const stride = S + TAG;
    const first = Math.floor(a / S);
    const end = Math.floor(last / S);
    const from = HEADER_BYTES + first * stride;
    const to = Math.min(this.cipherSize - 1, HEADER_BYTES + end * stride + stride - 1);
    const bytes = await this.fetchCipher(from, to);
    if (bytes.length !== to - from + 1) throw new CryptError('the server sent a different range');
    const parts: Uint8Array[] = [];
    for (let i = first; i <= end; i++) {
      const at = (i - first) * stride;
      parts.push(await openSegment(fileKey, header, i, count, bytes.subarray(at, Math.min(bytes.length, at + stride))));
    }
    const joined = parts.length === 1 ? (parts[0] as Uint8Array) : concat(...parts);
    return joined.slice(a - first * S, last - first * S + 1);
  }

  /**
   * The plaintext from the start, `limit` bytes at most, in parts of about
   * 1 MiB handed to `take` (so a big file can go straight to disk).
   */
  async readAll(take: (part: Uint8Array, done: number, total: number) => Promise<void> | void, options: { limit?: number; signal?: AbortSignal } = {}): Promise<void> {
    const total = Math.min(await this.plainSize(), options.limit ?? Number.MAX_SAFE_INTEGER);
    const step = Math.max(1, Math.floor((1 << 20) / (await this.segmentSize()))) * (await this.segmentSize());
    let at = 0;
    if (total === 0) {
      await take(new Uint8Array(0), 0, 0);
      return;
    }
    while (at < total) {
      if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const part = await this.read(at, Math.min(total, at + step) - 1);
      at += part.length;
      await take(part, at, total);
      if (!part.length) break;
    }
  }
}

const readers = new WeakMap<FetchCipher, WeakMap<CryptoKey, CipherObject>>();

/** Plaintext bytes [a, b] of an object opened with its own file key (header cached per fetchCipher). */
export async function readRange(fetchCipher: FetchCipher, cipherSize: number, fileKey: CryptoKey, a: number, b: number): Promise<Uint8Array> {
  let byKey = readers.get(fetchCipher);
  if (!byKey) {
    byKey = new WeakMap();
    readers.set(fetchCipher, byKey);
  }
  let reader = byKey.get(fileKey);
  if (!reader) {
    reader = new CipherObject(fetchCipher, cipherSize, { file: fileKey });
    byKey.set(fileKey, reader);
  }
  return reader.read(a, b);
}

const imported = new Map<string, Promise<CryptoKey>>();

/** A raw key as a decrypt-only WebCrypto key, the same object each time (readers cache by key identity). */
export function keyFor(raw: Uint8Array): Promise<CryptoKey> {
  const id = Array.from(raw, (byte) => byte.toString(16).padStart(2, '0')).join('');
  let key = imported.get(id);
  if (!key) {
    key = importAesKey(raw, ['decrypt']);
    imported.set(id, key);
  }
  return key;
}
