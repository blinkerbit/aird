// Playing and showing end-to-end files through the service worker
// (docs/e2ee-api.md §6.3), shared by Encrypted storage and chat: the page
// hands the worker a stream token, the ciphertext's URL and the file key (as
// a non-extractable, decrypt-only CryptoKey), and points <video>/<audio>/<img>
// at /__e2ee/<token>. The worker (aird/static/js/sw-e2ee-stream.js) answers
// with Range, fetching and decrypting segments as the element asks, so a
// large video seeks without being downloaded first. Moved here from
// apps/files/vault/stream.ts (builder F's), which re-exports it.
//
// The browser may stop the worker and with it every token. When it is asked
// for a token it lost, it asks the open pages; this page answers for the
// tokens it opened. Without a controlling worker (a private window, the first
// visit), the file is decrypted whole into a blob URL instead.
import { parseHeader } from './files/format';

const TYPE = 'aird-e2ee-stream';

export interface StreamSource {
  /** Same-origin URL of the ciphertext that answers HTTP Range. */
  readonly url: string;
  readonly cipherSize: number;
  readonly plainSize: number;
  /** Content type the element gets. */
  readonly type: string;
  /** The object's 96-byte header. */
  readonly header: Uint8Array;
  readonly fileKey: CryptoKey;
  /** Segment size (default: the header's). */
  readonly segment?: number;
  /** The whole plaintext, when there is no worker to stream it. */
  readonly fallback: () => Promise<Blob>;
}

export interface OpenStream {
  /** For the element's src. */
  readonly src: string;
  /** Whether the worker streams it (false: a blob URL). */
  readonly streamed: boolean;
  /** Done with it: the worker forgets the token, or the blob URL is revoked. */
  close(): void;
}

interface RegisterMessage {
  readonly type: typeof TYPE;
  readonly op: 'register';
  readonly token: string;
  readonly url: string;
  readonly size: number;
  readonly plainSize: number;
  readonly mime: string;
  readonly segment: number;
  readonly header: Uint8Array;
  readonly key: CryptoKey;
}

interface Postable {
  postMessage(message: unknown): void;
}

const registry = new Map<string, RegisterMessage>();
let listeningOn: ServiceWorkerContainer | null = null;

function workers(): ServiceWorkerContainer | null {
  return (typeof navigator !== 'undefined' && navigator.serviceWorker) || null;
}

function newToken(): string {
  // 18 bytes: 24 base64 characters, no padding.
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_');
}

/** A decrypt-only copy the page can't read back (the key as it is when it is already non-extractable). */
async function decryptOnly(key: CryptoKey): Promise<CryptoKey> {
  if (!key.extractable) return key;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  try {
    return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
  } finally {
    raw.fill(0);
  }
}

function canPost(value: unknown): value is Postable {
  return typeof (value as Partial<Postable> | null)?.postMessage === 'function';
}

/** Answer the worker's lookups for tokens this page opened (one listener a page). */
function listen(container: ServiceWorkerContainer): void {
  if (listeningOn === container) return;
  listeningOn = container;
  container.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: unknown; op?: unknown; token?: unknown } | null;
    if (data?.type !== TYPE || data.op !== 'lookup') return;
    const message = registry.get(String(data.token));
    if (!message) return;
    const target = canPost(event.source) ? event.source : container.controller;
    try {
      target?.postMessage(message);
    } catch {
      // The worker went away again; the element gets its 404 and the viewer says so.
    }
  });
}

async function blobStream(source: StreamSource): Promise<OpenStream> {
  const src = URL.createObjectURL(await source.fallback());
  return { src, streamed: false, close: () => URL.revokeObjectURL(src) };
}

/** A src for the file: streamed by the service worker, or a blob URL without one. */
export async function openStream(source: StreamSource): Promise<OpenStream> {
  const container = workers();
  const controller = container?.controller ?? null;
  if (!container || !controller || source.header.length < 96) return blobStream(source);
  let segment: number;
  try {
    segment = source.segment ?? parseHeader(source.header).segmentSize;
  } catch {
    return blobStream(source);
  }
  const token = newToken();
  const message: RegisterMessage = {
    type: TYPE,
    op: 'register',
    token,
    url: source.url,
    size: source.cipherSize,
    plainSize: source.plainSize,
    mime: source.type || 'application/octet-stream',
    segment,
    header: source.header.slice(0, 96),
    key: await decryptOnly(source.fileKey),
  };
  listen(container);
  registry.set(token, message);
  try {
    controller.postMessage(message);
  } catch {
    registry.delete(token);
    return blobStream(source);
  }
  let closed = false;
  return {
    src: `/__e2ee/${token}`,
    streamed: true,
    close() {
      if (closed) return;
      closed = true;
      registry.delete(token);
      try {
        container.controller?.postMessage({ type: TYPE, op: 'forget', token });
      } catch {
        // Nothing to tell a worker that is gone.
      }
    },
  };
}

/** Forget every stream this page opened (sign-out, tests). */
export function forgetAllStreams(): void {
  const controller = workers()?.controller ?? null;
  for (const token of registry.keys()) {
    try {
      controller?.postMessage({ type: TYPE, op: 'forget', token });
    } catch {
      // As in close().
    }
  }
  registry.clear();
}

/** Tests: the page listens on a fresh container again. */
export function resetStreamsForTests(): void {
  registry.clear();
  listeningOn = null;
}
