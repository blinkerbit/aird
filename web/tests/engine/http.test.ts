// The fetch wrapper: one error shape for every way a request can fail.
import { describe, expect, it, vi } from 'vitest';
import { createHttp } from '@engine/http';
import type { HttpOptions } from '@engine/http';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function setup(handler: Handler, extra: Partial<HttpOptions> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = urlOf(input);
    calls.push({ url, init });
    return Promise.resolve(handler(url, init));
  });
  let token = 'one';
  const http = createHttp({ xsrf: () => token, fetch, base: 'http://aird.test', ...extra });
  return { http, calls, setToken: (next: string) => (token = next) };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const header = (init: RequestInit, name: string) => new Headers(init.headers).get(name);

describe('http', () => {
  it('sends JSON, with the XSRF token on writes only', async () => {
    const { http, calls } = setup(() => json({ ok: true }));
    await expect(http.post('/api/x', { a: 1 }, { query: { page: 2, skip: undefined } })).resolves.toEqual({ ok: true });
    await http.get('/api/y');
    expect(calls[0]?.url).toBe('http://aird.test/api/x?page=2');
    expect(calls[0]?.init.body).toBe('{"a":1}');
    expect(header(calls[0]!.init, 'X-XSRFToken')).toBe('one');
    expect(header(calls[0]!.init, 'Content-Type')).toBe('application/json');
    expect(calls[0]?.init).toMatchObject({ credentials: 'same-origin', redirect: 'manual', cache: 'no-store' });
    expect(header(calls[1]!.init, 'X-XSRFToken')).toBeNull();
  });

  it('treats 401, a redirect and a login page as signed out', async () => {
    const onAuthExpired = vi.fn();
    const answers = [json({ error: 'auth_required' }, 401), new Response(null, { status: 302, headers: { Location: '/login' } }), new Response('<html>', { headers: { 'Content-Type': 'text/html' } })];
    const { http } = setup(() => answers.shift()!, { onAuthExpired });
    for (let i = 0; i < 3; i += 1) await expect(http.get('/api/x')).rejects.toMatchObject({ code: 'auth_expired' });
    expect(onAuthExpired).toHaveBeenCalledTimes(3);
  });

  it('keeps a refused device signature or a removed device apart from signing out, with the server code as reason', async () => {
    const onAuthExpired = vi.fn();
    const answers = [json({ error: 'bad_device_sig', detail: 'stale' }, 401), json({ error: 'device_removed' }, 401)];
    const { http } = setup(() => answers.shift()!, { onAuthExpired });
    await expect(http.post('/api/keys/x', {})).rejects.toMatchObject({ code: 'forbidden', status: 401, reason: 'bad_device_sig', message: 'stale' });
    await expect(http.get('/api/keys/me')).rejects.toMatchObject({ code: 'forbidden', status: 401, reason: 'device_removed', message: 'device_removed' });
    expect(onAuthExpired).not.toHaveBeenCalled();
  });

  it('refreshes a stale XSRF token once and tries again', async () => {
    const refreshXsrf = vi.fn(() => {
      ctl.setToken('two');
      return Promise.resolve('two');
    });
    const ctl = setup((_url, init) => (header(init, 'X-XSRFToken') === 'two' ? json({ done: true }) : json({ error: 'xsrf_stale' }, 403)), { refreshXsrf });
    await expect(ctl.http.post('/api/x', {})).resolves.toEqual({ done: true });
    expect(refreshXsrf).toHaveBeenCalledOnce();
    expect(ctl.calls).toHaveLength(2);
  });

  it('reports signing out found on the retry after a stale token', async () => {
    const onAuthExpired = vi.fn();
    const answers = [json({ error: 'xsrf_stale' }, 403), new Response('<html>', { headers: { 'Content-Type': 'text/html' } })];
    const { http } = setup(() => answers.shift()!, { onAuthExpired, refreshXsrf: () => Promise.resolve('two') });
    await expect(http.post('/api/x', {})).rejects.toMatchObject({ code: 'auth_expired' });
    expect(onAuthExpired).toHaveBeenCalledOnce();
  });

  it('reads rate limits, gateway and JMAP errors from the body', async () => {
    const answers = [
      json({ error: 'rate_limited' }, 429, { 'Retry-After': '7' }),
      json({ type: 'urn:aird:gateway:forbiddenMethod', detail: 'Principal/set is not allowed.' }, 403),
      json({ type: 'urn:aird:gateway:rateLimited', retryAfter: 3 }, 429),
      json({ type: 'urn:ietf:params:jmap:error:limit', detail: 'Too many calls.' }, 400),
      json({ detail: 'Kaput' }, 500),
    ];
    const { http } = setup(() => answers.shift()!);
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'rate_limited', status: 429, retryAfter: 7 });
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'gateway', gateway: 'urn:aird:gateway:forbiddenMethod', message: 'Principal/set is not allowed.' });
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'rate_limited', retryAfter: 3 });
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'jmap', jmapType: 'limit', message: 'Too many calls.' });
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'internal', status: 500, message: 'Kaput' });
  });

  it("treats Stalwart's 'too many requests at once' as a rate limit, and other limits as final", async () => {
    // As recorded through the gateway (web/tests/fixtures/jmap/concurrency-limit.json).
    const busy = { type: 'urn:ietf:params:jmap:error:limit', status: 400, detail: 'The request exceeds the maximum number of concurrent requests.', limit: 'maxConcurrentRequests' };
    const problem = { 'Content-Type': 'application/problem+json' };
    const answers = [json(busy, 400, problem), json({ ...busy, limit: 'maxSizeRequest', detail: 'Too big.' }, 400, problem)];
    const { http } = setup(() => answers.shift()!);
    await expect(http.post('/api/mail/jmap', {})).rejects.toMatchObject({ code: 'rate_limited', status: 400, jmapType: 'limit', message: busy.detail });
    await expect(http.post('/api/mail/jmap', {})).rejects.toMatchObject({ code: 'jmap', jmapType: 'limit', message: 'Too big.' });
  });

  it('tells reachability and maps no network to offline', async () => {
    const onReachability = vi.fn();
    let up = false;
    const { http } = setup(
      () => {
        if (!up) throw new TypeError('Failed to fetch');
        return json({});
      },
      { onReachability },
    );
    await expect(http.get('/a')).rejects.toMatchObject({ code: 'offline' });
    up = true;
    await http.get('/a');
    expect(onReachability.mock.calls).toEqual([[false], [true]]);
  });

  it('gives up after the timeout, and stops when asked', async () => {
    const hang: Handler = (_url, init) =>
      new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    const { http } = setup(hang);
    await expect(http.get('/slow', { timeoutMs: 20 })).rejects.toMatchObject({ code: 'timeout' });
    const controller = new AbortController();
    const pending = http.get('/slow', { signal: controller.signal, timeoutMs: 0 });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'aborted' });
  });

  it('downloads blobs with progress', async () => {
    const { http } = setup(() => new Response('hello world', { headers: { 'Content-Type': 'text/plain', 'Content-Length': '11' } }));
    const progress: [number, number | null][] = [];
    const blob = await http.request<Blob>('/file', { expect: 'blob', onProgress: (loaded, total) => progress.push([loaded, total]) });
    expect(await blob.text()).toBe('hello world');
    expect(progress[0]).toEqual([0, 11]);
    expect(progress.at(-1)).toEqual([11, 11]);
  });
});
