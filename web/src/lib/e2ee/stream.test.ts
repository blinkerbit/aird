// The shared stream client's page side (./stream.ts; the worker itself is
// tested in apps/files/vault/stream.test.ts, through the re-export there):
// a token registered with a decrypt-only key, a blob URL without a worker,
// and every token forgotten on sign-out.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { importAesKey } from './crypto/aead';
import { testDrbg } from './crypto/random';
import { encryptFile } from './files/encrypt';
import { HEADER_BYTES, openFileKey, parseHeader } from './files/format';
import { forgetAllStreams, openStream, resetStreamsForTests } from './stream';

const rng = testDrbg('lib-stream.test');

async function source(length: number) {
  const plain = new Uint8Array(length).fill(5);
  const container = await importAesKey(rng(32));
  const file = encryptFile(new Blob([plain]), container, { rng });
  const header = (await file.slice(0, HEADER_BYTES)).slice();
  return {
    url: '/api/chat/files/x?raw=1',
    cipherSize: file.size,
    plainSize: length,
    type: 'audio/ogg',
    header,
    fileKey: await openFileKey(parseHeader(header), container, true),
    fallback: vi.fn(() => Promise.resolve(new Blob([plain]))),
  };
}

function install(controller: { postMessage: ReturnType<typeof vi.fn> } | null): void {
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller, addEventListener: vi.fn() } });
}

afterEach(() => {
  resetStreamsForTests();
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
  vi.restoreAllMocks();
});

describe('openStream (lib/e2ee)', () => {
  it('registers a token with a decrypt-only key, and sign-out forgets it', async () => {
    const controller = { postMessage: vi.fn() };
    install(controller);
    const src = await source(1000);
    const open = await openStream(src);
    expect(open.streamed).toBe(true);
    const message = controller.postMessage.mock.calls[0]![0] as { op: string; key: CryptoKey; mime: string };
    expect(message).toMatchObject({ op: 'register', mime: 'audio/ogg' });
    expect(message.key.extractable).toBe(false);
    expect(message.key.usages).toEqual(['decrypt']);
    forgetAllStreams();
    expect(controller.postMessage).toHaveBeenLastCalledWith({ type: 'aird-e2ee-stream', op: 'forget', token: open.src.slice('/__e2ee/'.length) });
  });

  it('opens the file whole into a blob URL without a worker', async () => {
    install(null);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:aird/z');
    const src = await source(10);
    expect(await openStream(src)).toMatchObject({ src: 'blob:aird/z', streamed: false });
    expect(src.fallback).toHaveBeenCalledOnce();
  });
});
