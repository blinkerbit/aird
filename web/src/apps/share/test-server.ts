// Tests only: a fake Aird for Share's requests, standing in for
// getEngine().http (the pattern of apps/meet/test-server.ts). It answers from
// a route table and fails the way the engine's http does (an EngineError with
// the server's status), so screens see what they would see for real.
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
  readonly body: unknown;
}

export type FakeHandler = (request: FakeRequest) => unknown;

const CODES: Readonly<Record<number, EngineErrorCode>> = { 400: 'bad_request', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 429: 'rate_limited', 503: 'unavailable' };

export function refusal(status: number, error: string): EngineError {
  return new EngineError({ code: CODES[status] ?? 'internal', status, message: error });
}

export class FakeServer {
  readonly #routes = new Map<string, FakeHandler>();
  readonly requests: FakeRequest[] = [];

  route(method: string, path: string, handler: FakeHandler): void {
    this.#routes.set(`${method.toUpperCase()} ${path}`, handler);
  }

  /** Every change asked for so far (all but GETs). */
  writes(): { method: string; path: string; query: string; body: unknown }[] {
    return this.requests.filter((request) => request.method !== 'GET').map(({ method, path, query, body }) => ({ method, path, query: query.toString(), body }));
  }

  async #handle(url: string, options: RequestOptions & { json?: unknown } = {}): Promise<unknown> {
    await Promise.resolve();
    const target = new URL(url, 'http://aird.test');
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) target.searchParams.set(key, String(value));
    }
    const body = options.json === undefined ? undefined : (JSON.parse(JSON.stringify(options.json)) as unknown);
    const request: FakeRequest = { method: (options.method ?? 'GET').toUpperCase(), path: target.pathname, query: target.searchParams, body };
    this.requests.push(request);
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
