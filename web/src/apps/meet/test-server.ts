// Tests only: a fake Aird for Meet's requests, standing in for
// getEngine().http. It answers each request from a route table and fails the
// way the engine's own http does (an EngineError with the server's status and
// its `error` text), so screens see what they would see for real.
//
// Section tests can't start the real test engine ('@engine/testing' is
// outside what a section may import), so each test file mocks getEngine():
//
//   const engine = vi.hoisted(() => ({ http: null as Http | null }));
//   vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof Engine>()), getEngine: () => engine }));
//   beforeEach(() => { server = new FakeServer(); engine.http = server.http; });
import type { EngineErrorCode, Http, RequestOptions } from '@engine';
import { EngineError } from '@engine';

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  /** The JSON body as the server would parse it. */
  readonly body: unknown;
}

export type FakeHandler = (request: FakeRequest) => unknown;

// As engine/http maps statuses (Aird's capitalised `error` texts don't match its body codes).
const CODES: Readonly<Record<number, EngineErrorCode>> = {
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

/** The error engine/http raises for this status and server message. */
export function refusal(status: number, error: string): EngineError {
  const code = CODES[status] ?? (status >= 500 ? 'internal' : 'bad_request');
  return new EngineError({ code, status, message: error });
}

function parsedBody(options: RequestOptions): unknown {
  // What crosses the wire: JSON text, read back by the server.
  if (options.json !== undefined) return JSON.parse(JSON.stringify(options.json)) as unknown;
  return typeof options.body === 'string' ? (JSON.parse(options.body) as unknown) : options.body;
}

export class FakeServer {
  readonly #routes = new Map<string, FakeHandler>();
  readonly #failures: (EngineError | 'offline')[] = [];
  /** Every request that reached the server, in order. */
  readonly requests: FakeRequest[] = [];

  /** Answer `method path` (path without the query) with the handler's result; it may throw an EngineError. */
  route(method: string, path: string, handler: FakeHandler): void {
    this.#routes.set(`${method.toUpperCase()} ${path}`, handler);
  }

  /** The next request fails like this, whatever it is. */
  failNext(failure: { readonly status: number; readonly error: string } | 'offline'): void {
    this.#failures.push(failure === 'offline' ? failure : refusal(failure.status, failure.error));
  }

  /** How many times `method path` reached the server. */
  count(method: string, path: string): number {
    return this.requests.filter((request) => request.method === method && request.path === path).length;
  }

  /** Every change asked for so far (all but GETs). */
  writes(): { method: string; path: string; body: unknown }[] {
    return this.requests.filter((request) => request.method !== 'GET').map(({ method, path, body }) => ({ method, path, body }));
  }

  async #handle(url: string, options: RequestOptions = {}): Promise<unknown> {
    await Promise.resolve();
    const target = new URL(url, 'http://aird.test');
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) target.searchParams.set(key, String(value));
    }
    const failure = this.#failures.shift();
    if (failure === 'offline') throw new EngineError({ code: 'offline', message: 'Failed to fetch' });
    const request: FakeRequest = { method: (options.method ?? 'GET').toUpperCase(), path: target.pathname, query: target.searchParams, body: parsedBody(options) };
    this.requests.push(request);
    if (failure) throw failure;
    const handler = this.#routes.get(`${request.method} ${request.path}`);
    if (!handler) throw refusal(404, 'Not found');
    return handler(request);
  }

  readonly http: Http = {
    request: <T>(url: string, options?: RequestOptions) => this.#handle(url, options) as Promise<T>,
    get: <T>(url: string, options?: RequestOptions) => this.#handle(url, { ...options, method: 'GET' }) as Promise<T>,
    post: <T>(url: string, json?: unknown, options?: RequestOptions) => this.#handle(url, { ...options, method: 'POST', json }) as Promise<T>,
    put: <T>(url: string, json?: unknown, options?: RequestOptions) => this.#handle(url, { ...options, method: 'PUT', json }) as Promise<T>,
    patch: <T>(url: string, json?: unknown, options?: RequestOptions) => this.#handle(url, { ...options, method: 'PATCH', json }) as Promise<T>,
    del: <T>(url: string, options?: RequestOptions) => this.#handle(url, { ...options, method: 'DELETE' }) as Promise<T>,
    xsrf: () => 'test-xsrf',
  };
}
