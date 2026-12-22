/**
 * Encrypted storage streams in the service worker (docs/e2ee-api.md §6.3,
 * docs/e2ee-format.md §7.1-7.2). sw.js loads this with importScripts and asks
 * it first for every fetch: globalThis.airdE2EEStream(event, url) answers
 * GET /__e2ee/<token> (true) and leaves everything else alone (false).
 *
 * A page registers a stream by message, with the file key as a non-extractable
 * CryptoKey (web/src/apps/files/vault/stream.ts):
 *   {type:'aird-e2ee-stream', op:'register', token, url, size, plainSize, mime, segment, header, key}
 *   {type:'aird-e2ee-stream', op:'forget', token}
 * The worker then serves /__e2ee/<token> with Range (206, 200, 416), fetching
 * the ciphertext from url in Range parts and decrypting segment by segment, so
 * <video> and <audio> can seek in a file the server can't read. A segment that
 * doesn't open ends the stream with an error: never partial or wrong bytes.
 *
 * The browser may stop the worker at any time, and its tokens with it. A
 * fetch for a token it doesn't know asks every open page
 * ({type:'aird-e2ee-stream', op:'lookup', token}) and waits a few seconds for
 * one to register it again; then 404.
 */
(function (scope) {
  'use strict';

  const TYPE = 'aird-e2ee-stream';
  const PREFIX = '/__e2ee/';
  const HEADER_BYTES = 96;
  const TAG = 16;
  const MIN_SEG = 1024;
  const MAX_SEG = 1 << 24;
  /** Tokens kept; the oldest go first. */
  const MAX_TOKENS = 64;
  /** Segments fetched per Range request (1 MiB of 64 KiB segments). */
  const BATCH = 16;
  const TOKEN_RE = /^[A-Za-z0-9_-]{22,128}$/;
  const RANGE_RE = /^bytes=(\d*)-(\d*)$/;

  const streams = new Map();
  const waiting = new Map();

  function lookupMs() {
    const wanted = Number(scope.__airdE2EEStreamLookupMs);
    return wanted > 0 ? wanted : 3000;
  }

  function isCount(n) {
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  }

  function segmentCount(size, seg) {
    return Math.max(1, Math.ceil((size - HEADER_BYTES) / (seg + TAG)));
  }

  function headerBytes(value) {
    if (value instanceof Uint8Array) return value.slice(0, HEADER_BYTES);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0, HEADER_BYTES));
    return null;
  }

  function sameOriginUrl(raw) {
    try {
      const url = new URL(String(raw), scope.location.origin);
      return url.origin === scope.location.origin ? url.href : null;
    } catch {
      return null;
    }
  }

  /** The stream a register message describes, or null when anything about it is off. */
  function entryOf(data) {
    const header = headerBytes(data.header);
    const url = sameOriginUrl(data.url);
    const seg = data.segment;
    const key = data.key;
    if (!TOKEN_RE.test(String(data.token || '')) || !url || !header || header.length !== HEADER_BYTES) return null;
    if (!isCount(data.size) || !isCount(data.plainSize) || !isCount(seg) || seg < MIN_SEG || seg > MAX_SEG) return null;
    if (!key || typeof key !== 'object' || key.algorithm?.name !== 'AES-GCM') return null;
    const count = Math.max(1, Math.ceil(data.plainSize / seg));
    if (data.size !== HEADER_BYTES + data.plainSize + TAG * count) return null;
    return {
      url,
      size: data.size,
      plainSize: data.plainSize,
      seg,
      count: segmentCount(data.size, seg),
      header,
      prefix: header.slice(28, 35),
      key,
      mime: typeof data.mime === 'string' && data.mime ? data.mime.slice(0, 200) : 'application/octet-stream',
    };
  }

  function remember(token, entry) {
    streams.delete(token);
    streams.set(token, entry);
    while (streams.size > MAX_TOKENS) streams.delete(streams.keys().next().value);
    const resolvers = waiting.get(token);
    if (resolvers) {
      waiting.delete(token);
      resolvers.forEach((resolve) => resolve(entry));
    }
  }

  scope.addEventListener('message', (event) => {
    if (event.origin && event.origin !== scope.location.origin) return;
    const data = event.data;
    if (!data || data.type !== TYPE) return;
    if (data.op === 'register') {
      const entry = entryOf(data);
      if (entry) remember(String(data.token), entry);
    } else if (data.op === 'forget') {
      streams.delete(String(data.token));
    }
  });

  /** The stream for token, asking the open pages when the worker lost it (null after the wait). */
  async function find(token) {
    const known = streams.get(token);
    if (known) return known;
    const found = new Promise((resolve) => {
      const resolvers = waiting.get(token) || new Set();
      resolvers.add(resolve);
      waiting.set(token, resolvers);
      setTimeout(() => {
        resolvers.delete(resolve);
        if (!resolvers.size && waiting.get(token) === resolvers) waiting.delete(token);
        resolve(null);
      }, lookupMs());
    });
    try {
      const pages = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
      pages.forEach((page) => {
        try {
          page.postMessage({ type: TYPE, op: 'lookup', token });
        } catch (err) {
          console.debug('e2ee stream lookup not sent', err);
        }
      });
    } catch (err) {
      console.debug('e2ee stream lookup failed', err);
    }
    return found;
  }

  /** {start, end} of a single Range, null to send it all, 'bad' when it can't be met. */
  function parseRange(raw, total) {
    if (!raw) return null;
    const text = String(raw).trim();
    if (text.includes(',')) return null;
    const match = RANGE_RE.exec(text);
    if (!match) return null;
    const [, a, b] = match;
    if (a === '' && b === '') return null;
    if (a === '') {
      const n = Number(b);
      if (!n || !total) return 'bad';
      return { start: Math.max(0, total - n), end: total - 1 };
    }
    const start = Number(a);
    const end = b === '' ? total - 1 : Number(b);
    if (b !== '' && end < start) return null;
    if (start >= total) return 'bad';
    return { start, end: Math.min(end, total - 1) };
  }

  function nonceOf(prefix, index, last) {
    const nonce = new Uint8Array(12);
    nonce.set(prefix, 0);
    nonce[7] = (index >>> 24) & 0xff;
    nonce[8] = (index >>> 16) & 0xff;
    nonce[9] = (index >>> 8) & 0xff;
    nonce[10] = index & 0xff;
    nonce[11] = last ? 1 : 0;
    return nonce;
  }

  async function openSegment(entry, index, sealed) {
    try {
      const plain = await scope.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonceOf(entry.prefix, index, index === entry.count - 1), additionalData: entry.header, tagLength: 128 },
        entry.key,
        sealed
      );
      return new Uint8Array(plain);
    } catch {
      throw new Error(`e2ee stream: segment ${index} does not open`);
    }
  }

  async function fetchCipher(entry, from, to, signal) {
    const res = await scope.fetch(entry.url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Range: `bytes=${from}-${to}` },
      signal,
    });
    if (res.status !== 206 && res.status !== 200) throw new Error(`e2ee stream: ciphertext fetch failed (${res.status})`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    // A server that ignored Range sent the whole object.
    if (res.status === 200 && bytes.length === entry.size) bytes = bytes.slice(from, to + 1);
    if (bytes.length !== to - from + 1) throw new Error('e2ee stream: the server sent a different range');
    return bytes;
  }

  /** Plaintext [start, end] as a stream that fetches and decrypts BATCH segments per pull. */
  function plainStream(entry, start, end) {
    const stride = entry.seg + TAG;
    const lastSeg = Math.floor(end / entry.seg);
    let next = Math.floor(start / entry.seg);
    const abort = new AbortController();
    return new scope.ReadableStream({
      async pull(controller) {
        if (next > lastSeg) {
          controller.close();
          return;
        }
        const first = next;
        const upto = Math.min(lastSeg, first + BATCH - 1);
        next = upto + 1;
        try {
          const from = HEADER_BYTES + first * stride;
          const to = Math.min(entry.size - 1, HEADER_BYTES + upto * stride + stride - 1);
          const bytes = await fetchCipher(entry, from, to, abort.signal);
          for (let i = first; i <= upto; i++) {
            const at = (i - first) * stride;
            const plain = await openSegment(entry, i, bytes.subarray(at, Math.min(bytes.length, at + stride)));
            const base = i * entry.seg;
            const lo = Math.max(start, base) - base;
            const hi = Math.min(end, base + plain.length - 1) - base + 1;
            if (hi > lo) controller.enqueue(plain.subarray(lo, hi));
          }
          if (next > lastSeg) controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
      cancel() {
        abort.abort();
      },
    }, { highWaterMark: 0 });
  }

  function notFound() {
    return new scope.Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  async function respond(request, url) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new scope.Response('', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    let token = '';
    try {
      token = decodeURIComponent(url.pathname.slice(PREFIX.length));
    } catch {
      return notFound();
    }
    if (!TOKEN_RE.test(token)) return notFound();
    const entry = await find(token);
    if (!entry) return notFound();
    const total = entry.plainSize;
    const headers = {
      'Content-Type': entry.mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    const range = parseRange(request.headers.get('range'), total);
    if (range === 'bad') {
      return new scope.Response('', { status: 416, headers: { ...headers, 'Content-Range': `bytes */${total}` } });
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    const length = total ? end - start + 1 : 0;
    headers['Content-Length'] = String(length);
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    const status = range ? 206 : 200;
    const body = request.method === 'HEAD' || !length ? null : plainStream(entry, start, end);
    return new scope.Response(body, { status, headers });
  }

  scope.airdE2EEStream = function airdE2EEStream(event, url) {
    try {
      if (url.origin !== scope.location.origin || !url.pathname.startsWith(PREFIX)) return false;
    } catch {
      return false;
    }
    event.respondWith(respond(event.request, url));
    return true;
  };
})(globalThis);
