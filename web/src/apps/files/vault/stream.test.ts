// The service-worker stream (aird/static/js/sw-e2ee-stream.js) run in a small
// stand-in worker, and the page side (./stream.ts) that registers with it:
// ranges across segments, the whole file, suffix ranges, 416, a worker that
// lost its tokens asking the pages again, a tampered file, and the blob URL
// without a worker.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importAesKey } from '@lib/e2ee/crypto/aead';
import { testDrbg } from '@lib/e2ee/crypto/random';
import { encryptFile } from '@lib/e2ee/files/encrypt';
import { HEADER_BYTES, openFileKey, parseHeader, TAG } from '@lib/e2ee/files/format';
import { forgetAllStreams, openStream, resetStreamsForTests } from './stream';

/** Bytes compared in a plain loop: toEqual walks typed arrays element by element, which takes minutes on a busy machine. */
function expectBytes(got: Uint8Array, want: Uint8Array): void {
  expect(got).toHaveLength(want.length);
  let first = -1;
  for (let i = 0; i < got.length && first < 0; i++) if (got[i] !== want[i]) first = i;
  expect(first).toBe(-1);
}

// web/tsconfig.json leaves out Node's types, so the modules are loaded untyped and described here.
const load = (name: string): Promise<unknown> => import(/* @vite-ignore */ name);
const fs = (await load('node:fs')) as { readFileSync(path: string, encoding: 'utf8'): string };
const nodeUrl = (await load('node:url')) as { fileURLToPath(href: string): string };
const HERE = nodeUrl.fileURLToPath(import.meta.url);
const SOURCE = fs.readFileSync(`${HERE.slice(0, HERE.lastIndexOf('/web/src/'))}/aird/static/js/sw-e2ee-stream.js`, 'utf8');
const ORIGIN = 'https://aird.test';
const CIPHER_URL = '/files/.aird-vault/root/OOOOOOOOOOOOOOOOOOOOOO.e2e?download=1';
const SEG = 1024;
const TOKEN = 'tttttttttttttttttttttt';
const rng = testDrbg('vault-stream.test');
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + 5) % 251);

interface Made {
  readonly plain: Uint8Array;
  readonly cipher: Uint8Array;
  readonly header: Uint8Array;
  readonly fileKey: CryptoKey;
  readonly extractableKey: CryptoKey;
}

async function made(length: number): Promise<Made> {
  const plain = pattern(length);
  const container = await importAesKey(rng(32));
  const file = encryptFile(new Blob([plain]), container, { segmentSize: SEG, rng });
  const cipher = await file.slice(0, file.size);
  const header = cipher.slice(0, HEADER_BYTES);
  const parsed = parseHeader(header);
  return { plain, cipher, header, fileKey: await openFileKey(parsed, container), extractableKey: await openFileKey(parsed, container, true) };
}

function registerOf(file: Made, token = TOKEN): Record<string, unknown> {
  return {
    type: 'aird-e2ee-stream',
    op: 'register',
    token,
    url: CIPHER_URL,
    size: file.cipher.length,
    plainSize: file.plain.length,
    mime: 'video/mp4',
    segment: SEG,
    header: file.header,
    key: file.fileKey,
  };
}

interface Page {
  postMessage: ReturnType<typeof vi.fn>;
}

/** The script in a stand-in worker global; `served` is what its fetches get. */
function worker(served: Uint8Array, pages: Page[] = []) {
  const listeners: ((event: { origin: string; data: unknown }) => void)[] = [];
  const ranges: string[] = [];
  const scope: Record<string, unknown> = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: { origin: string; data: unknown }) => void) => {
      if (type === 'message') listeners.push(listener);
    },
    crypto: globalThis.crypto,
    ReadableStream: globalThis.ReadableStream,
    Response: globalThis.Response,
    clients: { matchAll: vi.fn(() => Promise.resolve(pages)) },
    fetch: vi.fn((url: string, init: { headers: Record<string, string> }) => {
      expect(url).toBe(ORIGIN + CIPHER_URL);
      const range = init.headers['Range'] ?? '';
      ranges.push(range);
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match) return Promise.resolve(new Response(served as Uint8Array<ArrayBuffer>, { status: 200 }));
      const a = Number(match[1]);
      const b = Number(match[2]);
      return Promise.resolve(new Response(served.slice(a, b + 1), { status: 206 }));
    }),
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- the classic script under test
  const run = new Function('globalThis', SOURCE) as (global: unknown) => void;
  run(scope);
  const handle = scope['airdE2EEStream'] as (event: unknown, url: URL) => boolean;
  return {
    scope,
    ranges,
    send(data: unknown, origin = ORIGIN) {
      for (const listener of listeners) listener({ origin, data });
    },
    async get(path: string, range?: string, method = 'GET'): Promise<{ handled: boolean; response: Response | null }> {
      let answer: Promise<Response> | null = null;
      const event = {
        request: { method, url: ORIGIN + path, headers: new Headers(range ? { Range: range } : {}) },
        respondWith(response: Promise<Response>) {
          answer = response;
        },
      };
      const handled = handle(event, new URL(path, ORIGIN));
      const pending = answer as Promise<Response> | null;
      return { handled, response: pending ? await pending : null };
    },
  };
}

const bytesOf = async (response: Response | null) => new Uint8Array(await response!.arrayBuffer());

describe('the worker stream', () => {
  it('leaves every other URL to sw.js', async () => {
    const file = await made(100);
    const sw = worker(file.cipher);
    expect((await sw.get('/files/x')).handled).toBe(false);
    expect((await sw.get('/static/js/sw-e2ee-stream.js')).handled).toBe(false);
    const elsewhere = { request: {}, respondWith: vi.fn() };
    expect((sw.scope['airdE2EEStream'] as (e: unknown, u: URL) => boolean)(elsewhere, new URL('https://other.test/__e2ee/' + TOKEN))).toBe(false);
    expect(elsewhere.respondWith).not.toHaveBeenCalled();
  });

  it('serves ranges across segment boundaries', async () => {
    const file = await made(5 * SEG + 300);
    const sw = worker(file.cipher);
    sw.send(registerOf(file));
    for (const [a, b] of [[0, 9], [SEG - 3, SEG + 2], [100, 4 * SEG + 7], [5 * SEG, 5 * SEG + 299], [2 * SEG, 2 * SEG]]) {
      const { handled, response } = await sw.get(`/__e2ee/${TOKEN}`, `bytes=${a}-${b}`);
      expect(handled).toBe(true);
      expect(response!.status).toBe(206);
      expect(response!.headers.get('Content-Range')).toBe(`bytes ${a}-${b}/${file.plain.length}`);
      expect(response!.headers.get('Content-Length')).toBe(String(b! - a! + 1));
      expect(response!.headers.get('Content-Type')).toBe('video/mp4');
      expect(response!.headers.get('Accept-Ranges')).toBe('bytes');
      expect(response!.headers.get('Cache-Control')).toBe('no-store');
      expectBytes(await bytesOf(response), file.plain.slice(a, b! + 1));
    }
  });

  it('fetches only the segments a range covers, in batches', async () => {
    const file = await made(40 * SEG);
    const sw = worker(file.cipher);
    sw.send(registerOf(file));
    const { response } = await sw.get(`/__e2ee/${TOKEN}`, `bytes=${3 * SEG + 1}-${3 * SEG + 5}`);
    expectBytes(await bytesOf(response), file.plain.slice(3 * SEG + 1, 3 * SEG + 6));
    const stride = SEG + TAG;
    expect(sw.ranges).toEqual([`bytes=${HEADER_BYTES + 3 * stride}-${HEADER_BYTES + 4 * stride - 1}`]);
    sw.ranges.length = 0;
    const whole = await sw.get(`/__e2ee/${TOKEN}`);
    expectBytes(await bytesOf(whole.response), file.plain);
    expect(sw.ranges).toHaveLength(3);
  });

  it('serves the whole file without a Range, and open-ended and suffix ranges', async () => {
    const file = await made(3 * SEG + 17);
    const sw = worker(file.cipher);
    sw.send(registerOf(file));
    const whole = await sw.get(`/__e2ee/${TOKEN}`);
    expect(whole.response!.status).toBe(200);
    expect(whole.response!.headers.get('Content-Length')).toBe(String(file.plain.length));
    expectBytes(await bytesOf(whole.response), file.plain);
    const tail = await sw.get(`/__e2ee/${TOKEN}`, 'bytes=-20');
    expect(tail.response!.status).toBe(206);
    expectBytes(await bytesOf(tail.response), file.plain.slice(-20));
    const from = await sw.get(`/__e2ee/${TOKEN}`, `bytes=${2 * SEG}-`);
    expect(from.response!.headers.get('Content-Range')).toBe(`bytes ${2 * SEG}-${file.plain.length - 1}/${file.plain.length}`);
    expectBytes(await bytesOf(from.response), file.plain.slice(2 * SEG));
    const past = await sw.get(`/__e2ee/${TOKEN}`, 'bytes=0-999999999');
    expectBytes(await bytesOf(past.response), file.plain);
  });

  it('answers 416 for a range past the end, and HEAD without a body', async () => {
    const file = await made(500);
    const sw = worker(file.cipher);
    sw.send(registerOf(file));
    const bad = await sw.get(`/__e2ee/${TOKEN}`, 'bytes=500-600');
    expect(bad.response!.status).toBe(416);
    expect(bad.response!.headers.get('Content-Range')).toBe('bytes */500');
    const head = await sw.get(`/__e2ee/${TOKEN}`, undefined, 'HEAD');
    expect(head.response!.status).toBe(200);
    expect(head.response!.headers.get('Content-Length')).toBe('500');
    expect(await bytesOf(head.response)).toHaveLength(0);
    expect(sw.ranges).toHaveLength(0);
  });

  it('serves an empty file', async () => {
    const file = await made(0);
    const sw = worker(file.cipher);
    sw.send(registerOf(file));
    const { response } = await sw.get(`/__e2ee/${TOKEN}`);
    expect(response!.status).toBe(200);
    expect(await bytesOf(response)).toHaveLength(0);
  });

  it('ends the stream with an error when a segment was changed', async () => {
    const file = await made(4 * SEG);
    const tampered = file.cipher.slice();
    const at = HEADER_BYTES + (SEG + TAG) + 10;
    tampered[at] = (tampered[at] ?? 0) ^ 1;
    const sw = worker(tampered);
    sw.send(registerOf(file));
    const first = await sw.get(`/__e2ee/${TOKEN}`, `bytes=0-${SEG - 1}`);
    expectBytes(await bytesOf(first.response), file.plain.slice(0, SEG));
    const { response } = await sw.get(`/__e2ee/${TOKEN}`, `bytes=0-${2 * SEG}`);
    await expect(response!.arrayBuffer()).rejects.toThrow();
  });

  it('refuses register messages from elsewhere or that do not add up', async () => {
    const file = await made(300);
    const sw = worker(file.cipher);
    sw.scope['__airdE2EEStreamLookupMs'] = 10;
    sw.send(registerOf(file), 'https://evil.test');
    sw.send({ ...registerOf(file, 'uuuuuuuuuuuuuuuuuuuuuu'), url: 'https://evil.test/x' });
    sw.send({ ...registerOf(file, 'vvvvvvvvvvvvvvvvvvvvvv'), size: file.cipher.length + 1 });
    sw.send({ ...registerOf(file, 'short') });
    for (const token of [TOKEN, 'uuuuuuuuuuuuuuuuuuuuuu', 'vvvvvvvvvvvvvvvvvvvvvv', 'short']) {
      expect((await sw.get(`/__e2ee/${token}`)).response!.status).toBe(404);
    }
  });

  it('asks the open pages for a token it lost, and serves it once one answers', async () => {
    const file = await made(2 * SEG + 5);
    const pages: Page[] = [];
    const sw = worker(file.cipher, pages);
    const quiet: Page = { postMessage: vi.fn() };
    const answering: Page = {
      postMessage: vi.fn((message: { op: string; token: string }) => {
        if (message.op === 'lookup') queueMicrotask(() => sw.send(registerOf(file, message.token)));
      }),
    };
    pages.push(quiet, answering);
    const { response } = await sw.get(`/__e2ee/${TOKEN}`, 'bytes=1-2000');
    expect(quiet.postMessage).toHaveBeenCalledWith({ type: 'aird-e2ee-stream', op: 'lookup', token: TOKEN });
    expect(sw.scope['clients']).toBeDefined();
    expect(response!.status).toBe(206);
    expectBytes(await bytesOf(response), file.plain.slice(1, 2001));
  });

  it('answers 404 when no page knows the token', async () => {
    const file = await made(100);
    const page: Page = { postMessage: vi.fn() };
    const sw = worker(file.cipher, [page]);
    sw.scope['__airdE2EEStreamLookupMs'] = 15;
    const { response } = await sw.get(`/__e2ee/${TOKEN}`);
    expect(page.postMessage).toHaveBeenCalledTimes(1);
    expect(response!.status).toBe(404);
  });

  it('forgets a token when the page says so', async () => {
    const file = await made(100);
    const sw = worker(file.cipher);
    sw.scope['__airdE2EEStreamLookupMs'] = 10;
    sw.send(registerOf(file));
    sw.send({ type: 'aird-e2ee-stream', op: 'forget', token: TOKEN });
    expect((await sw.get(`/__e2ee/${TOKEN}`)).response!.status).toBe(404);
  });

  it('keeps the newest 64 tokens', async () => {
    const file = await made(100);
    const sw = worker(file.cipher);
    sw.scope['__airdE2EEStreamLookupMs'] = 10;
    const tokens = Array.from({ length: 65 }, (_, i) => `token${String(i).padStart(17, '0')}`);
    for (const token of tokens) sw.send(registerOf(file, token));
    expect((await sw.get(`/__e2ee/${tokens[0]}`)).response!.status).toBe(404);
    expect((await sw.get(`/__e2ee/${tokens[64]}`)).response!.status).toBe(200);
  });
});

describe('the page side', () => {
  type Listener = (event: { data: unknown; source: unknown }) => void;
  let listener: Listener | null = null;

  function install(controller: { postMessage: ReturnType<typeof vi.fn> } | null) {
    listener = null;
    const container = {
      controller,
      addEventListener: vi.fn((type: string, fn: Listener) => {
        if (type === 'message') listener = fn;
      }),
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: container });
    return container;
  }

  afterEach(() => {
    resetStreamsForTests();
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
  });

  const sourceOf = (file: Made, fallback = vi.fn(() => Promise.resolve(new Blob([file.plain as Uint8Array<ArrayBuffer>])))) => ({
    url: CIPHER_URL,
    cipherSize: file.cipher.length,
    plainSize: file.plain.length,
    type: 'audio/mpeg',
    header: file.header,
    fileKey: file.extractableKey,
    fallback,
  });

  it('decrypts to a blob URL when no worker controls the page', async () => {
    install(null);
    const file = await made(50);
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:aird/x');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const source = sourceOf(file);
    const open = await openStream(source);
    expect(open).toMatchObject({ src: 'blob:aird/x', streamed: false });
    expect(source.fallback).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    open.close();
    expect(revoke).toHaveBeenCalledWith('blob:aird/x');
  });

  it('registers with the worker, with a key the page cannot read back', async () => {
    const controller = { postMessage: vi.fn() };
    install(controller);
    const file = await made(3 * SEG);
    const source = sourceOf(file);
    const open = await openStream(source);
    expect(open.streamed).toBe(true);
    expect(open.src).toMatch(/^\/__e2ee\/[A-Za-z0-9_-]{22,}$/);
    expect(source.fallback).not.toHaveBeenCalled();
    const message = controller.postMessage.mock.calls[0]![0] as Record<string, unknown> & { key: CryptoKey; header: Uint8Array };
    expect(message).toMatchObject({ type: 'aird-e2ee-stream', op: 'register', token: open.src.slice(8), url: CIPHER_URL, size: file.cipher.length, plainSize: 3 * SEG, mime: 'audio/mpeg', segment: SEG });
    expect(message.key.extractable).toBe(false);
    expect(message.key.usages).toEqual(['decrypt']);
    expect(message.header).toEqual(file.header);

    // What the page sends is what the worker takes.
    const sw = worker(file.cipher);
    sw.send(message);
    const { response } = await sw.get(open.src, 'bytes=10-2000');
    expectBytes(await bytesOf(response), file.plain.slice(10, 2001));

    open.close();
    expect(controller.postMessage).toHaveBeenLastCalledWith({ type: 'aird-e2ee-stream', op: 'forget', token: open.src.slice(8) });
  });

  it('answers the worker when it lost a token, until the stream is closed', async () => {
    const controller = { postMessage: vi.fn() };
    const container = install(controller);
    const file = await made(100);
    const open = await openStream(sourceOf(file));
    const second = await openStream(sourceOf(file));
    expect(container.addEventListener).toHaveBeenCalledTimes(1);
    const token = open.src.slice(8);
    const worker = { postMessage: vi.fn() };
    listener!({ data: { type: 'aird-e2ee-stream', op: 'lookup', token }, source: worker });
    expect(worker.postMessage).toHaveBeenCalledWith(expect.objectContaining({ op: 'register', token }));
    listener!({ data: { type: 'aird-e2ee-stream', op: 'lookup', token: 'unknown-token-xxxxxxxxxx' }, source: worker });
    listener!({ data: { type: 'something-else', op: 'lookup', token }, source: worker });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    // No source that can take a message: the controller gets it.
    listener!({ data: { type: 'aird-e2ee-stream', op: 'lookup', token }, source: null });
    expect(controller.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'register', token }));
    open.close();
    listener!({ data: { type: 'aird-e2ee-stream', op: 'lookup', token }, source: worker });
    expect(worker.postMessage).toHaveBeenCalledTimes(1);
    forgetAllStreams();
    expect(controller.postMessage).toHaveBeenLastCalledWith({ type: 'aird-e2ee-stream', op: 'forget', token: second.src.slice(8) });
  });

  it('falls back to a blob URL for a header it cannot read', async () => {
    install({ postMessage: vi.fn() });
    const file = await made(10);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:aird/y');
    const open = await openStream({ ...sourceOf(file), header: new Uint8Array(96) });
    expect(open.streamed).toBe(false);
  });
});
