// Tests only: guest links, sealed folder lists and encrypted objects made the
// way builder F's Files code makes them (link format v1, see link.ts), and a
// fake server for the public vault routes.
import type { Argon2Params } from '@lib/e2ee/crypto/argon2';
import { aeadSeal, importAesKey } from '@lib/e2ee/crypto/aead';
import { b64u, concat, utf8 } from '@lib/e2ee/crypto/bytes';
import { L } from '@lib/e2ee/crypto/label';
import { encryptFile } from '@lib/e2ee/files/encrypt';

const random = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length));

export const newKey = (): Uint8Array<ArrayBuffer> => random(32);
export const newId = (): string => b64u(random(16)).slice(0, 22);

/** The n= value: iv || aead(K, iv, note, L('vault-link|' + shareId)). */
export async function sealNote(key: Uint8Array, shareId: string, note: unknown): Promise<string> {
  const iv = random(12);
  return b64u(concat(iv, await aeadSeal(key, iv, utf8(JSON.stringify(note)), L(`vault-link|${shareId}`))));
}

export async function keyLink(key: Uint8Array, shareId: string, note: unknown): Promise<string> {
  return `#k=${b64u(key)}&n=${await sealNote(key, shareId, note)}`;
}

export async function passwordLink(key: Uint8Array, shareId: string, note: unknown, password: string, params: Argon2Params): Promise<string> {
  const argon = await import('@lib/e2ee/crypto/argon2');
  const salt = random(16);
  const iv = random(12);
  const pk = await argon.argon2idHere(argon.passphraseBytes(password), salt, params);
  const sealed = await aeadSeal(pk, iv, key, L(`vault-link-pw|${shareId}`));
  return `#p=${b64u(salt)}.${b64u(sealed)}.${b64u(iv)}&n=${await sealNote(key, shareId, note)}`;
}

/** A sealed manifest box {v:1, iv, ct}. */
export async function sealManifest(folderKey: Uint8Array, owner: string, folder: string, manifest: unknown): Promise<{ v: 1; iv: string; ct: string }> {
  const iv = random(12);
  const ct = await aeadSeal(folderKey, iv, utf8(JSON.stringify(manifest)), L(`manifest|${owner}|${folder}`));
  return { v: 1, iv: b64u(iv), ct: b64u(ct) };
}

export interface MadeObject {
  readonly cipher: Uint8Array<ArrayBuffer>;
  /** The file key, raw. */
  readonly fileKey: Uint8Array<ArrayBuffer>;
}

/** An encrypted object of `plain` under container key `containerRaw`. */
export async function makeObject(plain: Uint8Array, containerRaw: Uint8Array, segmentSize = 1024): Promise<MadeObject> {
  const container = await importAesKey(containerRaw, ['encrypt', 'decrypt']);
  const made = encryptFile(new Blob([plain as Uint8Array<ArrayBuffer>]), container, { segmentSize });
  const cipher = await made.slice(0, made.size);
  const fileKey = new Uint8Array(await crypto.subtle.exportKey('raw', await made.fileKey));
  return { cipher: cipher as Uint8Array<ArrayBuffer>, fileKey };
}

export function bytesOf(length: number, seed = 7): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

export interface FakeServer {
  readonly asked: string[];
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** The public vault routes for one share: its listing (or an error status) and objects with Range. */
export function fakeServer(shareId: string, objects: Readonly<Record<string, Uint8Array>>, extra: { manifest?: unknown; status?: number; error?: string } = {}): FakeServer {
  const asked: string[] = [];
  return {
    asked,
    fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : String(input), 'http://aird.test');
      asked.push(url.pathname);
      const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
      if (extra.status) return json({ error: extra.error ?? 'expired' }, extra.status);
      if (url.pathname === `/api/public/vault/${shareId}`) {
        const listed = Object.entries(objects).map(([id, bytes]) => ({ id, size: bytes.length }));
        return json(extra.manifest ? { objects: listed, manifest: { rev: 1, manifest: extra.manifest } } : { objects: listed });
      }
      const match = /^\/api\/public\/vault\/[^/]+\/o\/([^/]+)$/.exec(url.pathname);
      const bytes = match ? objects[match[1] ?? ''] : undefined;
      if (!bytes) return json({ error: 'not_found' }, 404);
      const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('Range') ?? '');
      if (!range) return Promise.resolve(new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200 }));
      const start = Number(range[1]);
      const end = Math.min(bytes.length - 1, Number(range[2]));
      return Promise.resolve(
        new Response(bytes.slice(start, end + 1), {
          status: 206,
          headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Content-Type': 'application/octet-stream' },
        }),
      );
    },
  };
}
