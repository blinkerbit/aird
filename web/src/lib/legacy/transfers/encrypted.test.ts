// Encrypted storage through the real kept engine (file-transfer-http.js):
// options.cipher sends slices the page encrypts as they are asked for, small
// in one POST and large as a ranged session; options.decipher reads plaintext
// ranges part by part. A fake server keeps the bytes; the files are made and
// read with lib/e2ee's file format.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { decryptRange } from '@lib/e2ee/files/decrypt';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import { cipherSizeOf, SEG } from '@lib/e2ee/files/format';
import { loadTransfers, type TransferEngine } from './engine';
import { resetTransfersForTests, transfers } from './tracker';

interface Stored {
  bytes: Uint8Array;
  received: Set<string>;
}

const server = {
  objects: new Map<string, Uint8Array>(),
  sessions: new Map<string, { dir: string; name: string; total: number; stored: Stored }>(),
  puts: [] as { start: number; end: number }[],
  posts: 0,
  rangeGets: [] as string[],
};

function keyOf(dir: string, name: string): string {
  return `${decodeURIComponent(dir)}/${decodeURIComponent(name)}`;
}

function bodyBytes(body: unknown): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return Promise.resolve(body.slice());
  if (body instanceof Blob) return body.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  if (body instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(body));
  throw new Error('unexpected body');
}

/** The XHR the engine sends uploads with: answers from the fake server. */
class FakeXhr {
  status = 0;
  responseText = '';
  private method = '';
  private url = '';
  private headers: Record<string, string> = {};
  private listeners: Record<string, (() => void)[]> = {};
  readonly upload = { addEventListener: () => undefined };
  withCredentials = false;
  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners[type] ?? [];
    list.push(listener);
    this.listeners[type] = list;
  }
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  abort(): void {
    this.fire('abort');
  }
  private fire(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener();
    if (type === 'load' || type === 'abort' || type === 'error') for (const listener of this.listeners['loadend'] ?? []) listener();
  }
  send(body: unknown): void {
    void bodyBytes(body).then((bytes) => {
      if (this.method === 'POST' && this.url.startsWith('/upload')) {
        server.posts += 1;
        server.objects.set(keyOf(this.headers['x-upload-dir'] ?? '', this.headers['x-upload-filename'] ?? ''), bytes);
        this.status = 200;
        this.responseText = '{}';
      } else if (this.method === 'PUT') {
        const id = decodeURIComponent(this.url.split('/').pop() ?? '');
        const session = server.sessions.get(id);
        const match = /bytes (\d+)-(\d+)\/(\d+)/.exec(this.headers['content-range'] ?? '');
        if (!session || !match) {
          this.status = 404;
        } else {
          const start = Number(match[1]);
          const end = Number(match[2]);
          server.puts.push({ start, end });
          session.stored.bytes.set(bytes, start);
          session.stored.received.add(`${start}-${end}`);
          const got = [...session.stored.received].reduce((sum, range) => {
            const [a, b] = range.split('-').map(Number);
            return sum + ((b ?? 0) - (a ?? 0) + 1);
          }, 0);
          if (got >= session.total) {
            server.objects.set(`${session.dir}/${session.name}`, session.stored.bytes);
            this.status = 201;
          } else {
            this.status = 200;
          }
        }
      }
      this.fire('load');
    });
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.pathname + input.search : input.url;
}

function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  return Promise.resolve(answer(urlOf(input).replace(/^https?:\/\/[^/]+/, ''), init));
}

function answer(path: string, init: RequestInit): Response {
  if (path === '/api/upload/range/session' && init.method === 'POST') {
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { upload_dir: string; filename: string; total_size: number };
    const id = `s${server.sessions.size + 1}`;
    server.sessions.set(id, { dir: body.upload_dir, name: body.filename, total: body.total_size, stored: { bytes: new Uint8Array(body.total_size), received: new Set() } });
    return json({ upload_id: id, chunk_bytes: 90 * 1024 * 1024 });
  }
  if (path.startsWith('/api/upload/range/') && path.endsWith('/status')) return json({ complete: false, ranges: [] });
  if (path.startsWith('/obj/')) {
    const object = server.objects.get(decodeURIComponent(path.slice(5)));
    if (!object) return new Response('', { status: 404 });
    const range = new Headers(init.headers).get('Range') ?? '';
    server.rangeGets.push(range);
    const match = /bytes=(\d+)-(\d+)/.exec(range);
    if (!match) return new Response(object.slice(), { status: 200 });
    const a = Number(match[1]);
    const b = Math.min(Number(match[2]), object.length - 1);
    return new Response(object.slice(a, b + 1), { status: 206 });
  }
  return new Response('', { status: 404 });
}

function bytesOf(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

/** Big typed arrays compare by digest: toEqual walks them element by element (minutes, without yielding). */
async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return `${bytes.length}:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

let engine: TransferEngine;
let containerKey: CryptoKey;

beforeAll(async () => {
  Object.assign(globalThis, { XMLHttpRequest: FakeXhr, fetch: fakeFetch });
  containerKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  engine = await loadTransfers();
});

afterEach(() => {
  resetTransfersForTests();
  server.objects.clear();
  server.sessions.clear();
  server.puts.length = 0;
  server.rangeGets.length = 0;
  server.posts = 0;
});

async function roundTrip(size: number): Promise<{ plain: Uint8Array; back: Uint8Array }> {
  const plain = bytesOf(size, size);
  const encrypted = encryptFile(new Blob([plain]), containerKey);
  const outcome = await engine.uploadEncrypted({ cipher: encrypted, folder: '.aird-vault/root', name: 'AAAAAAAAAAAAAAAAAAAAAA.e2e', label: 'report.pdf' });
  expect(outcome).toBe('done');
  const stored = server.objects.get('.aird-vault/root/AAAAAAAAAAAAAAAAAAAAAA.e2e');
  expect(stored?.length).toBe(cipherSizeOf(size));
  const cipherSize = encrypted.size;
  const result = await engine.downloadDecrypted({
    url: '/obj/.aird-vault%2Froot%2FAAAAAAAAAAAAAAAAAAAAAA.e2e',
    plainSize: size,
    segment: SEG,
    name: 'report.pdf',
    keep: true,
    read: (a, b, fetchCipher) => decryptRange(fetchCipher, cipherSize, containerKey, a, b),
  });
  expect(result.outcome).toBe('done');
  return { plain, back: new Uint8Array(await (result.blob ?? new Blob([])).arrayBuffer()) };
}

describe('encrypted transfers through the kept engine', () => {
  it('sends a small file in one request and reads it back decrypted', async () => {
    const { plain, back } = await roundTrip(200_000);
    expect(server.posts).toBe(1);
    expect(server.sessions.size).toBe(0);
    expect(await digest(back)).toBe(await digest(plain));
    // Shown under its real name, never the object's.
    expect(transfers.value.map((item) => item.name)).toEqual(['report.pdf', 'report.pdf']);
  });

  it('sends a large file as ranged parts of at most 8 MiB and reads it back in segment-aligned parts', async () => {
    const size = 33 * 1024 * 1024 + 777;
    const { plain, back } = await roundTrip(size);
    expect(server.posts).toBe(0);
    expect(server.sessions.size).toBe(1);
    expect(server.puts.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...server.puts.map((put) => put.end - put.start + 1))).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(back).toHaveLength(plain.length);
    expect(await digest(back)).toBe(await digest(plain));
    // Every ciphertext read starts on a segment boundary (or is the header).
    for (const range of server.rangeGets) {
      const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0);
      expect(start === 0 || (start - 96) % (SEG + 16) === 0).toBe(true);
    }
  }, 60_000);

  it('reads an empty file', async () => {
    const { plain, back } = await roundTrip(0);
    expect(await digest(back)).toBe(await digest(plain));
  });

  it('fails the download, never saving wrong bytes, when the ciphertext was changed', async () => {
    const plain = bytesOf(150_000, 7);
    const encrypted = encryptFile(new Blob([plain]), containerKey);
    await engine.uploadEncrypted({ cipher: encrypted, folder: '.aird-vault/root', name: 'BBBBBBBBBBBBBBBBBBBBBB.e2e', label: 'notes.txt' });
    const stored = server.objects.get('.aird-vault/root/BBBBBBBBBBBBBBBBBBBBBB.e2e');
    if (!stored) throw new Error('not stored');
    stored[200] = (stored[200] ?? 0) ^ 1;
    const size = encrypted.size;
    const result = await engine.downloadDecrypted({
      url: '/obj/.aird-vault%2Froot%2FBBBBBBBBBBBBBBBBBBBBBB.e2e',
      plainSize: plain.length,
      segment: SEG,
      name: 'notes.txt',
      keep: true,
      read: (a, b, fetchCipher) => decryptRange(fetchCipher, size, containerKey, a, b),
    });
    expect(result.outcome).toBe('failed');
    expect(result.blob).toBeUndefined();
    expect(transfers.value.find((item) => item.direction === 'download')?.status).toBe('failed');
  });
});
