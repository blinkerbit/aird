// GitLab's JSON API (/api/gitlab/*) over XMLHttpRequest instead of the
// engine's http. These routes answer 401 when the person has no GitLab token
// (and pass GitLab's own 401s through); the engine reads every 401 as "signed
// out" and would flip the whole app. Here a 401 is 'no_token' or
// 'token_rejected', and every other failure becomes a GitlabError the screen
// can put into words:
//
// * 403 with the plugin's own words is 'disabled'; a 403 HTML page (Tornado's
//   XSRF check, or a write after the session ended) is 'session'.
// * Some routes let a GitLab error escape as a 500 HTML page ('server').
// * A JSON body over 512 KiB makes most writes answer an empty 200: a write
//   with an empty answer did not happen ('too_large').
// * A GET that was redirected to the login page is 'signed_out'.
import { getEngine, readXsrfCookie } from '@engine';

export type GitlabFailure =
  | 'no_token'
  | 'token_rejected'
  | 'disabled'
  | 'forbidden'
  | 'session'
  | 'signed_out'
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'too_large'
  | 'rate_limited'
  | 'unavailable'
  | 'server'
  | 'offline'
  | 'timeout'
  | 'aborted'
  | 'bad_reply';

export class GitlabError extends Error {
  readonly failure: GitlabFailure;
  /** The HTTP status (0 when the request never got an answer). */
  readonly status: number;
  /** What the server (or GitLab, through it) said, if anything readable. */
  readonly detail: string;
  /** Seconds to wait before trying again (429). */
  readonly retryAfter: number | undefined;

  constructor(failure: GitlabFailure, options: { status?: number; detail?: string; retryAfter?: number } = {}) {
    super(options.detail || failure);
    this.name = 'GitlabError';
    this.failure = failure;
    this.status = options.status ?? 0;
    this.detail = options.detail ?? '';
    this.retryAfter = options.retryAfter;
  }
}

export function isGitlabError(error: unknown, failure?: GitlabFailure): error is GitlabError {
  return error instanceof GitlabError && (failure === undefined || error.failure === failure);
}

/** Token trouble: none saved, or GitLab refused the one there is. */
export function isTokenProblem(error: unknown): boolean {
  return isGitlabError(error, 'no_token') || isGitlabError(error, 'token_rejected');
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type QueryValue = string | number | readonly string[] | undefined;

export interface GitlabRequest {
  readonly method?: Method;
  /** Query parameters in order; a list repeats its name (name=a&name=b), as the server reads them. */
  readonly query?: Readonly<Record<string, QueryValue>>;
  /** Sent as JSON. */
  readonly json?: unknown;
  readonly signal?: AbortSignal;
  /** Default 60 s: GitLab can be slow, and the server waits up to 25 s per GitLab call. 0 waits for ever. */
  readonly timeoutMs?: number;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

/** The server's own words for "no token"; any other 401 is GitLab refusing the token it was given. */
const NO_TOKEN_WORDS = new Set([
  'Configure a GitLab token for this account',
  'GitLab binding or token missing',
  'GitLab token is not configured',
]);
/** The plugin is off, or not given to this person (handlers.py _require_gitlab). */
const DISABLED_WORDS = new Set(['GitLab integration is disabled.', 'GitLab is not assigned to this account.']);

/** /api/gitlab/<route>?<query>, lists as repeated names. */
export function gitlabUrl(route: string, query: GitlabRequest['query'] = {}): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (typeof value === 'string' || typeof value === 'number') params.append(name, String(value));
    else for (const item of value) params.append(name, item);
  }
  const search = params.toString();
  const base = `/api/gitlab/${route}`;
  return search ? `${base}?${search}` : base;
}

function xsrfToken(): string {
  try {
    return getEngine().http.xsrf();
  } catch {
    // No engine on this page (tests, or before it started): the cookie itself.
    return readXsrfCookie();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Words from a GitLab error body ({"message": "404 Project Not Found"} or {"message": {"base": ["…"]}}). */
function gitlabWords(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(gitlabWords).filter(Boolean).join(' ');
  if (isRecord(value)) {
    return Object.entries(value)
      .map(([key, inner]) => {
        const words = gitlabWords(inner);
        return key === 'base' || !words ? words : `${key} ${words}`;
      })
      .filter(Boolean)
      .join('; ');
  }
  return '';
}

/**
 * What the server said: its `error` text. GitLab's own errors arrive as the first
 * 300 characters of GitLab's answer, often JSON themselves; those are unwrapped.
 */
export function serverWords(body: unknown): string {
  if (!isRecord(body)) return '';
  const said = typeof body['error'] === 'string' ? body['error'] : gitlabWords(body['message']);
  const trimmed = said.trim();
  if (trimmed.startsWith('{')) {
    const inner = parseJson(trimmed);
    if (isRecord(inner)) {
      const words = gitlabWords(inner['message'] ?? inner['error_description'] ?? inner['error']);
      if (words) return words;
    }
  }
  return trimmed;
}

function retryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function failureFor(status: number, body: unknown, isJson: boolean): GitlabFailure {
  const words = serverWords(body);
  switch (status) {
    case 400:
      return 'invalid';
    case 401:
      return !words || NO_TOKEN_WORDS.has(words) ? 'no_token' : 'token_rejected';
    case 403:
      if (!isJson) return 'session';
      return DISABLED_WORDS.has(words) ? 'disabled' : 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'too_large';
    case 429:
      return 'rate_limited';
    case 502:
    case 503:
    case 504:
      return 'unavailable';
    default:
      return status >= 500 ? 'server' : 'invalid';
  }
}

/** The request went to the login page instead (XHR follows redirects). */
function redirected(xhr: XMLHttpRequest, url: string): boolean {
  if (!xhr.responseURL) return false;
  try {
    const asked = new URL(url, globalThis.location.href);
    const answered = new URL(xhr.responseURL, globalThis.location.href);
    return answered.pathname !== asked.pathname;
  } catch {
    return false;
  }
}

function readReply(xhr: XMLHttpRequest, method: Method, url: string): unknown {
  const status = xhr.status;
  const type = xhr.getResponseHeader('Content-Type') ?? '';
  const text = xhr.responseText || '';
  const looksJson = /json/i.test(type) || /^\s*[[{]/.test(text);
  const body = looksJson ? parseJson(text) : undefined;
  const isJson = body !== undefined;
  if (status >= 200 && status < 300) {
    if (redirected(xhr, url) && !isJson) throw new GitlabError('signed_out', { status });
    if (!text.trim()) {
      // A write answered with nothing: the server refused the body (over 512 KiB) and swallowed the 413.
      throw new GitlabError(method === 'GET' ? 'bad_reply' : 'too_large', { status });
    }
    if (!isJson) throw new GitlabError('bad_reply', { status });
    return body;
  }
  throw new GitlabError(failureFor(status, body, isJson), {
    status,
    detail: serverWords(body),
    retryAfter: status === 429 ? retryAfterSeconds(xhr.getResponseHeader('Retry-After')) : undefined,
  });
}

/** One call to /api/gitlab/<route>. Resolves with the parsed JSON; rejects with a GitlabError. */
export function gitlabRequest<T = unknown>(route: string, options: GitlabRequest = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const url = gitlabUrl(route, options.query);
  return new Promise<T>((resolve, reject) => {
    const signal = options.signal;
    if (signal?.aborted) {
      reject(new GitlabError('aborted'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const finish = (settle: () => void) => {
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    xhr.onload = () =>
      finish(() => {
        try {
          resolve(readReply(xhr, method, url) as T);
        } catch (error) {
          reject(error instanceof Error ? error : new GitlabError('bad_reply'));
        }
      });
    xhr.onerror = () => finish(() => reject(new GitlabError('offline')));
    xhr.ontimeout = () => finish(() => reject(new GitlabError('timeout')));
    xhr.onabort = () => finish(() => reject(new GitlabError('aborted')));
    xhr.open(method, url, true);
    xhr.timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    xhr.setRequestHeader('Accept', 'application/json');
    let body: string | null = null;
    if (options.json !== undefined) {
      xhr.setRequestHeader('Content-Type', 'application/json');
      body = JSON.stringify(options.json);
    }
    if (method !== 'GET') xhr.setRequestHeader('X-XSRFToken', xsrfToken());
    signal?.addEventListener('abort', onAbort, { once: true });
    xhr.send(body);
  });
}
