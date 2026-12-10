import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpError, postForm, postJson, requestJson } from '/static/js/core/http.js';

describe('http gateway', () => {
  afterEach(() => {
    document.cookie = '_xsrf=; Max-Age=0';
    vi.unstubAllGlobals();
  });

  function stubFetch(handler) {
    const fetchMock = vi.fn(handler);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('serialises JSON, injects XSRF, and parses the response', async () => {
    document.cookie = '_xsrf=tok';
    const fetchMock = stubFetch(async () => new Response(JSON.stringify({ ok: true }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    await expect(postJson('/api/x', { a: 1 })).resolves.toEqual({ ok: true });
    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.method).toBe('POST');
    expect(opts.body).toBe('{"a":1}');
    expect(opts.headers.get('X-XSRFToken')).toBe('tok');
    expect(opts.headers.get('Content-Type')).toBe('application/json');
  });

  it('throws HttpError with the server payload on failure', async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: 'nope' }), { status: 403 }));
    const err = await postJson('/api/x', {}).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(403);
    expect(err.message).toBe('nope');
    expect(err.data).toEqual({ error: 'nope' });
  });

  it('returns the payload without throwing when throwOnError is false', async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: 'bad' }), { status: 500 }));
    await expect(postJson('/api/x', {}, { throwOnError: false })).resolves.toEqual({ error: 'bad' });
  });

  it('tolerates unparsable JSON bodies', async () => {
    stubFetch(async () => new Response('not json'));
    await expect(requestJson('/api/x')).resolves.toEqual({});
  });

  it('posts form data and returns the raw response', async () => {
    document.cookie = '_xsrf=tok2';
    const fetchMock = stubFetch(async () => new Response('done'));
    const params = new URLSearchParams({ path: 'a.txt' });
    const res = await postForm('/rename', params);
    expect(await res.text()).toBe('done');
    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.body).toBe('path=a.txt');
    expect(opts.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    expect(opts.headers.get('X-XSRFToken')).toBe('tok2');
  });
});
