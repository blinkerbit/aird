// The one fetch wrapper. Every request to Aird goes through here, so errors look
// the same everywhere (see EngineErrorCode):
//
// * Signed out: new JSON routes answer 401, but Authentik's forward auth answers
//   a same-origin 302 to its login page. Requests don't follow redirects, so
//   that shows up as an opaque redirect; HTML where JSON was expected means the
//   same. Both are 'auth_expired'.
// * Writes carry the X-XSRFToken header. A 403 xsrf_stale refreshes the token
//   once and tries again.
// * No network is 'offline'; 429 is 'rate_limited' with the server's wait.
import { EngineError } from './errors';
import type { EngineErrorCode } from './types';

export type Expect = 'json' | 'blob' | 'text' | 'none';

export interface RequestOptions {
  readonly method?: string;
  /** Sent as JSON. */
  readonly json?: unknown;
  /** Sent as is (Blob, FormData, string). */
  readonly body?: BodyInit;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly signal?: AbortSignal;
  /** Default 30 s; 0 waits for ever (uploads, downloads). */
  readonly timeoutMs?: number;
  /** What the response holds. Default 'json'. */
  readonly expect?: Expect;
  /** The browser's cache. Default 'no-store'; 'force-cache' for files that never change. */
  readonly cache?: RequestCache;
  /** For 'blob': bytes so far and the total when known. */
  readonly onProgress?: (loaded: number, total: number | null) => void;
}

export interface Http {
  request<T = unknown>(url: string, options?: RequestOptions): Promise<T>;
  get<T = unknown>(url: string, options?: RequestOptions): Promise<T>;
  post<T = unknown>(url: string, json?: unknown, options?: RequestOptions): Promise<T>;
  put<T = unknown>(url: string, json?: unknown, options?: RequestOptions): Promise<T>;
  patch<T = unknown>(url: string, json?: unknown, options?: RequestOptions): Promise<T>;
  del<T = unknown>(url: string, options?: RequestOptions): Promise<T>;
  /** The X-XSRFToken value for requests made outside this wrapper (uploads with progress). */
  xsrf(): string;
}

export interface HttpOptions {
  /** The XSRF token (the `_xsrf` cookie on the page; handed to the worker). */
  readonly xsrf: () => string;
  /** Get a fresh token after a 403 xsrf_stale. */
  readonly refreshXsrf?: () => Promise<string>;
  /** Told about every 'auth_expired', so the engine can pause its outbox. */
  readonly onAuthExpired?: () => void;
  /** Told when a request reached the server, and when one couldn't. */
  readonly onReachability?: (online: boolean) => void;
  readonly fetch?: typeof fetch;
  /** Prefix for relative URLs. Default: this page's origin. */
  readonly base?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const STATUS_CODES: Readonly<Record<number, EngineErrorCode>> = {
  400: 'bad_request',
  401: 'auth_expired',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'too_large',
  429: 'rate_limited',
  502: 'unavailable',
  503: 'unavailable',
  504: 'unavailable',
};

/**
 * 401s that are not a lapsed sign-in: /api/keys/* refuses a device signature
 * (bad_device_sig) or a removed device (device_removed) with 401, and lib/e2ee
 * handles both itself. They must not pause the outbox like 'auth_expired'.
 */
const DEVICE_401: ReadonlySet<string> = new Set(['bad_device_sig', 'device_removed']);

const BODY_CODES: Readonly<Record<string, EngineErrorCode>> = {
  auth_required: 'auth_expired',
  xsrf_stale: 'xsrf_stale',
  forbidden: 'forbidden',
  not_found: 'not_found',
  conflict: 'conflict',
  rate_limited: 'rate_limited',
  too_large: 'too_large',
  bad_request: 'bad_request',
  unavailable: 'unavailable',
  disabled: 'disabled',
  internal: 'internal',
};

function withQuery(url: string, query: RequestOptions['query']): string {
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  if (!text) return url;
  return `${url}${url.includes('?') ? '&' : '?'}${text}`;
}

const JMAP_ERROR = 'urn:ietf:params:jmap:error:';
/** JMAP limits that pass once an earlier request finishes (RFC 8620 3.6.1). */
const BUSY_LIMITS = new Set(['maxConcurrentRequests', 'maxConcurrentUpload']);

/**
 * A JMAP request-level error. Stalwart answers too many requests at once with
 * HTTP 400 and no Retry-After: a rate limit to wait out, unlike a request that
 * is too big, which fails for good.
 */
function jmapRequestError(
  body: Record<string, unknown> | null,
  type: string,
  info: { readonly status: number; readonly retryAfter: number | undefined; readonly detail: string | undefined },
): EngineError {
  const name = type.slice(JMAP_ERROR.length);
  const busy = name === 'limit' && typeof body?.limit === 'string' && BUSY_LIMITS.has(body.limit);
  return new EngineError({ code: busy ? 'rate_limited' : 'jmap', status: info.status, jmapType: name, retryAfter: info.retryAfter, message: info.detail ?? type });
}

function retryAfterSeconds(response: Response, body: Record<string, unknown> | null): number | undefined {
  const fromBody = body?.retryAfter;
  if (typeof fromBody === 'number' && fromBody >= 0) return fromBody;
  const header = response.headers.get('Retry-After');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function isJsonType(response: Response): boolean {
  const type = response.headers.get('Content-Type') ?? '';
  return /\b(application\/(problem\+)?json|[a-z.+-]*\+json)\b/i.test(type);
}

function isHtml(response: Response): boolean {
  return /\btext\/html\b/i.test(response.headers.get('Content-Type') ?? '');
}

async function readErrorBody(response: Response): Promise<Record<string, unknown> | null> {
  if (!isJsonType(response)) return null;
  try {
    const body: unknown = await response.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The engine code for a status and the body's own `error` code. */
function codeFor(status: number, reason: string | undefined): EngineErrorCode {
  if (reason !== undefined && status === 401 && DEVICE_401.has(reason)) return 'forbidden';
  const fromBody = reason === undefined ? undefined : BODY_CODES[reason];
  return fromBody ?? STATUS_CODES[status] ?? (status >= 500 ? 'internal' : 'bad_request');
}

/** The EngineError a non-2xx response means. */
export async function errorFromResponse(response: Response): Promise<EngineError> {
  const status = response.status;
  if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    return new EngineError({ code: 'auth_expired', status, message: 'Signed out.' });
  }
  const body = await readErrorBody(response);
  const retryAfter = retryAfterSeconds(response, body);
  const detail = typeof body?.detail === 'string' ? body.detail : undefined;
  const gatewayType = typeof body?.type === 'string' && body.type.startsWith('urn:aird:gateway:') ? body.type : undefined;
  if (gatewayType) {
    const code: EngineErrorCode = gatewayType === 'urn:aird:gateway:rateLimited' ? 'rate_limited' : 'gateway';
    return new EngineError({ code, status, gateway: gatewayType, retryAfter, message: detail ?? gatewayType });
  }
  const jmapType = typeof body?.type === 'string' && body.type.startsWith(JMAP_ERROR) ? body.type : undefined;
  if (jmapType) return jmapRequestError(body, jmapType, { status, retryAfter, detail });
  const reason = typeof body?.error === 'string' ? body.error : undefined;
  const code = codeFor(status, reason);
  return new EngineError({ code, status, retryAfter, ...(reason === undefined ? {} : { reason }), message: detail ?? reason ?? `HTTP ${status}` });
}

async function readBlob(response: Response, onProgress: RequestOptions['onProgress']): Promise<Blob> {
  if (!onProgress || !response.body) return response.blob();
  const length = Number(response.headers.get('Content-Length'));
  const total = Number.isFinite(length) && length > 0 ? length : null;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let loaded = 0;
  onProgress(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  return new Blob(parts as BlobPart[], { type: response.headers.get('Content-Type') ?? '' });
}

async function readBody(response: Response, expect: Expect, onProgress: RequestOptions['onProgress']): Promise<unknown> {
  switch (expect) {
    case 'none':
      return undefined;
    case 'text':
      return response.text();
    case 'blob':
      return readBlob(response, onProgress);
    default:
      if (response.status === 204) return undefined;
      if (isHtml(response)) throw new EngineError({ code: 'auth_expired', status: response.status, message: 'Signed out.' });
      try {
        return (await response.json()) as unknown;
      } catch {
        throw new EngineError({ code: 'invalid', status: response.status, message: 'The server sent something that is not JSON.' });
      }
  }
}

/** Abort `signal` after `ms` (0: never), chained to the caller's own signal. */
function deadline(ms: number, outer: AbortSignal | undefined): { signal: AbortSignal; timedOut: () => boolean; done: () => void } {
  const controller = new AbortController();
  let expired = false;
  const onAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) controller.abort(outer.reason);
  else outer?.addEventListener('abort', onAbort, { once: true });
  const timer = ms > 0 ? setTimeout(() => {
    expired = true;
    controller.abort();
  }, ms) : undefined;
  return {
    signal: controller.signal,
    timedOut: () => expired,
    done: () => {
      if (timer !== undefined) clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    },
  };
}

export function createHttp(options: HttpOptions): Http {
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const base = options.base ?? (typeof location === 'undefined' ? 'http://localhost' : location.origin);

  function buildInit(method: string, opts: RequestOptions, signal: AbortSignal): RequestInit {
    const headers: Record<string, string> = { Accept: opts.expect === 'blob' ? '*/*' : 'application/json', ...opts.headers };
    let body = opts.body;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }
    if (!SAFE_METHODS.has(method)) headers['X-XSRFToken'] = options.xsrf();
    return { method, headers, body, signal, credentials: 'same-origin', redirect: 'manual', cache: opts.cache ?? 'no-store' };
  }

  async function once(url: string, opts: RequestOptions): Promise<unknown> {
    const method = (opts.method ?? 'GET').toUpperCase();
    const timer = deadline(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal);
    let response: Response;
    try {
      response = await doFetch(new URL(withQuery(url, opts.query), base).toString(), buildInit(method, opts, timer.signal));
    } catch (error) {
      timer.done();
      if (timer.timedOut()) throw new EngineError({ code: 'timeout', message: 'The server took too long.' });
      if (opts.signal?.aborted) throw new EngineError({ code: 'aborted', message: 'Stopped.' });
      options.onReachability?.(false);
      throw new EngineError({ code: 'offline', message: error instanceof Error ? error.message : 'No connection.' });
    }
    try {
      options.onReachability?.(true);
      if (!response.ok) throw await errorFromResponse(response);
      return await readBody(response, opts.expect ?? 'json', opts.onProgress);
    } catch (error) {
      if (timer.timedOut()) throw new EngineError({ code: 'timeout', message: 'The server took too long.' });
      throw EngineError.from(error);
    } finally {
      timer.done();
    }
  }

  async function request<T>(url: string, opts: RequestOptions = {}): Promise<T> {
    try {
      return (await once(url, opts)) as T;
    } catch (error) {
      let failure = EngineError.from(error);
      if (failure.code === 'xsrf_stale' && options.refreshXsrf) {
        await options.refreshXsrf();
        try {
          return (await once(url, opts)) as T;
        } catch (again) {
          failure = EngineError.from(again);
        }
      }
      if (failure.code === 'auth_expired') options.onAuthExpired?.();
      throw failure;
    }
  }

  return {
    request,
    get: (url, opts) => request(url, { ...opts, method: 'GET' }),
    post: (url, json, opts) => request(url, { ...opts, method: 'POST', json }),
    put: (url, json, opts) => request(url, { ...opts, method: 'PUT', json }),
    patch: (url, json, opts) => request(url, { ...opts, method: 'PATCH', json }),
    del: (url, opts) => request(url, { ...opts, method: 'DELETE' }),
    xsrf: options.xsrf,
  };
}
