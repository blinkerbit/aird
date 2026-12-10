// The GitLab client over a fake XMLHttpRequest: what it sends, and how each
// kind of answer the server gives becomes data or a GitlabError.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { gitlabRequest, gitlabUrl, isGitlabError, isTokenProblem, serverWords, type GitlabError } from './http';

const engine = vi.hoisted(() => {
  const state: { xsrf: string | null } = { xsrf: 'xsrf-from-engine' };
  return state;
});
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<typeof EngineModule>()),
  getEngine: () => {
    if (engine.xsrf === null) throw new Error('no engine');
    const token = engine.xsrf;
    return { http: { xsrf: () => token } };
  },
}));

interface Answer {
  readonly status?: number;
  readonly text?: string;
  readonly type?: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fail?: 'error' | 'timeout';
}

/** The request sent last, and how the next one is answered (null: never). */
const xhrs: { last: FakeXhr | null; answer: Answer | null } = { last: null, answer: null };

class FakeXhr {
  method = '';
  url = '';
  body: string | null = null;
  readonly headers: Record<string, string> = {};
  timeout = 0;
  status = 0;
  responseText = '';
  responseURL = '';
  aborted = false;
  #reply: Record<string, string> = {};
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  getResponseHeader(name: string): string | null {
    return this.#reply[name.toLowerCase()] ?? null;
  }

  send(body: string | null): void {
    this.body = body;
    xhrs.last = this;
    const answer = xhrs.answer;
    if (!answer) return; // left hanging: the test aborts it
    queueMicrotask(() => {
      if (this.aborted) return;
      if (answer.fail === 'error') return this.onerror?.();
      if (answer.fail === 'timeout') return this.ontimeout?.();
      this.status = answer.status ?? 200;
      this.responseText = answer.text ?? '';
      this.responseURL = answer.url ?? new URL(this.url, 'http://aird.test').href;
      this.#reply = { 'content-type': answer.type ?? 'application/json; charset=UTF-8' };
      for (const [name, value] of Object.entries(answer.headers ?? {})) this.#reply[name.toLowerCase()] = value;
      this.onload?.();
    });
  }

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
}

function answer(next: Answer | null): void {
  xhrs.answer = next;
}

async function failure(promise: Promise<unknown>): Promise<GitlabError> {
  try {
    await promise;
  } catch (error) {
    if (isGitlabError(error)) return error;
    throw error;
  }
  throw new Error('expected a GitlabError');
}

beforeEach(() => {
  xhrs.last = null;
  engine.xsrf = 'xsrf-from-engine';
  answer({ status: 200, text: '{"ok":true}' });
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('gitlabUrl', () => {
  it('repeats list parameters, as the server reads names', () => {
    expect(gitlabUrl('folder-meta', { path: 'Work/Q1 notes', name: ['a.txt', 'b&c.md'], skip: undefined })).toBe(
      '/api/gitlab/folder-meta?path=Work%2FQ1+notes&name=a.txt&name=b%26c.md',
    );
    expect(gitlabUrl('status')).toBe('/api/gitlab/status');
  });
});

describe('gitlabRequest', () => {
  it('asks for JSON and reads the answer', async () => {
    answer({ status: 200, text: '{"binding":null,"token_configured":true}' });
    await expect(gitlabRequest('status', { query: { path: 'Work' } })).resolves.toEqual({ binding: null, token_configured: true });
    const xhr = xhrs.last;
    expect(xhr?.method).toBe('GET');
    expect(xhr?.url).toBe('/api/gitlab/status?path=Work');
    expect(xhr?.headers['Accept']).toBe('application/json');
    expect(xhr?.headers['X-XSRFToken']).toBeUndefined();
    expect(xhr?.timeout).toBe(60_000);
  });

  it('sends JSON with the XSRF token on writes', async () => {
    await gitlabRequest('comments', { method: 'POST', query: { path: 'a.txt' }, json: { body: 'Hi' }, timeoutMs: 5000 });
    const xhr = xhrs.last;
    expect(xhr?.headers['Content-Type']).toBe('application/json');
    expect(xhr?.headers['X-XSRFToken']).toBe('xsrf-from-engine');
    expect(xhr?.body).toBe('{"body":"Hi"}');
    expect(xhr?.timeout).toBe(5000);
  });

  it('falls back to the cookie when there is no engine', async () => {
    engine.xsrf = null;
    document.cookie = '_xsrf=from-cookie';
    await gitlabRequest('token', { method: 'DELETE' });
    expect(xhrs.last?.headers['X-XSRFToken']).toBe('from-cookie');
    document.cookie = '_xsrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it("reads the server's codes on a 409: no token, a refused token, and any other conflict", async () => {
    answer({ status: 409, text: '{"error":"Configure a GitLab token for this account","code":"gitlab_token_missing"}' });
    const none = await failure(gitlabRequest('pipelines'));
    expect(none.failure).toBe('no_token');
    expect(isTokenProblem(none)).toBe(true);
    answer({ status: 409, text: '{"error":"{\\"message\\":\\"401 Unauthorized\\"}","code":"gitlab_token_refused"}' });
    const refused = await failure(gitlabRequest('mrs'));
    expect(refused.failure).toBe('token_rejected');
    expect(refused.detail).toBe('401 Unauthorized');
    expect(isTokenProblem(refused)).toBe(true);
    answer({ status: 409, text: '{"error":"Already linked","code":"conflict"}' });
    const other = await failure(gitlabRequest('bindings', { method: 'PUT', json: { code_project: 'x' } }));
    expect(other.failure).toBe('conflict');
    expect(isTokenProblem(other)).toBe(false);
  });

  it('reads a 401 as the Aird sign-in ending, never as token trouble', async () => {
    answer({ status: 401, text: '{"error":"Not signed in"}' });
    const ended = await failure(gitlabRequest('status'));
    expect(ended.failure).toBe('signed_out');
    expect(isTokenProblem(ended)).toBe(false);
  });

  it("reads the server's other codes: no link, GitLab down, GitLab's own refusals", async () => {
    answer({ status: 404, text: '{"error":"No GitLab binding for this folder","code":"gitlab_no_binding"}' });
    expect((await failure(gitlabRequest('mrs'))).failure).toBe('not_found');
    answer({ status: 502, text: '{"error":"GitLab is unreachable","code":"gitlab_unavailable"}' });
    const down = await failure(gitlabRequest('mrs'));
    expect(down.failure).toBe('unavailable');
    expect(down.detail).toBe('GitLab is unreachable');
    answer({ status: 429, text: '{"error":"{\\"message\\":\\"Too many requests\\"}","code":"gitlab_error"}', headers: { 'Retry-After': '30' } });
    const slow = await failure(gitlabRequest('board'));
    expect(slow.failure).toBe('rate_limited');
    expect(slow.retryAfter).toBe(30);
  });

  it('tells "GitLab is off" from a session problem on 403', async () => {
    answer({ status: 403, text: '{"error":"GitLab integration is disabled."}' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('disabled');
    answer({ status: 403, text: '{"error":"GitLab is not assigned to this account."}' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('disabled');
    answer({ status: 403, text: '<html><title>403: Forbidden</title></html>', type: 'text/html' });
    expect((await failure(gitlabRequest('comments', { method: 'POST', json: { body: 'x' } }))).failure).toBe('session');
    answer({ status: 403, text: '{"error":"Only the folder owner can promote via Aird GitLab token"}' });
    const other = await failure(gitlabRequest('comments/c1/promote', { method: 'POST' }));
    expect(other.failure).toBe('forbidden');
    expect(other.detail).toBe('Only the folder owner can promote via Aird GitLab token');
  });

  it('reads a 413 as too large, and an empty answer as a bad reply', async () => {
    answer({ status: 413, text: '{"error":"JSON request body too large","code":"too_large"}' });
    expect((await failure(gitlabRequest('comments', { method: 'POST', json: { body: 'x' } }))).failure).toBe('too_large');
    answer({ status: 200, text: '', type: 'text/html' });
    expect((await failure(gitlabRequest('bindings', { method: 'PUT', json: { code_project: 'x' } }))).failure).toBe('bad_reply');
    expect((await failure(gitlabRequest('status'))).failure).toBe('bad_reply');
  });

  it('reads a redirect to the login page as signed out', async () => {
    answer({ status: 200, text: '<!doctype html><title>Sign in</title>', type: 'text/html', url: 'http://aird.test/login?next=%2Fapi%2Fgitlab%2Fstatus' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('signed_out');
  });

  it('turns an uncaught server error page into a retryable failure', async () => {
    answer({ status: 500, text: '<html><title>500: Internal Server Error</title></html>', type: 'text/html' });
    const error = await failure(gitlabRequest('refresh', { method: 'POST' }));
    expect(error.failure).toBe('server');
    expect(error.detail).toBe('');
    answer({ status: 502, text: '{"error":"502 Bad Gateway"}' });
    expect((await failure(gitlabRequest('board'))).failure).toBe('unavailable');
  });

  it('keeps the server words for refusals, and the wait for 429', async () => {
    answer({ status: 400, text: '{"error":"board_iid out of range"}' });
    const invalid = await failure(gitlabRequest('bindings', { method: 'PUT', json: {} }));
    expect(invalid.failure).toBe('invalid');
    expect(invalid.message).toBe('board_iid out of range');
    answer({ status: 404, text: '{"error":"{\\"message\\":\\"404 Project Not Found\\"}"}' });
    expect((await failure(gitlabRequest('mrs'))).detail).toBe('404 Project Not Found');
    answer({ status: 429, text: '{"error":"Slow down"}', headers: { 'Retry-After': '12' } });
    const limited = await failure(gitlabRequest('dashboard'));
    expect(limited.failure).toBe('rate_limited');
    expect(limited.retryAfter).toBe(12);
  });

  it('says offline, timeout and aborted apart', async () => {
    answer({ fail: 'error' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('offline');
    answer({ fail: 'timeout' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('timeout');
    answer(null);
    const controller = new AbortController();
    const pending = gitlabRequest('board', { signal: controller.signal });
    controller.abort();
    expect((await failure(pending)).failure).toBe('aborted');
    expect(xhrs.last?.aborted).toBe(true);
    expect((await failure(gitlabRequest('board', { signal: controller.signal }))).failure).toBe('aborted');
  });

  it('refuses an answer that is not JSON', async () => {
    answer({ status: 200, text: 'Hello', type: 'text/plain' });
    expect((await failure(gitlabRequest('status'))).failure).toBe('bad_reply');
  });
});

describe('serverWords', () => {
  it("reads Aird's error text and GitLab's nested messages", () => {
    expect(serverWords({ error: 'Comment is too long' })).toBe('Comment is too long');
    expect(serverWords({ error: '{"message":{"base":["Title is too long"],"labels":["is invalid"]}}' })).toBe('Title is too long; labels is invalid');
    expect(serverWords({ error: '{"error":"invalid_token","error_description":"Token was revoked"}' })).toBe('Token was revoked');
    expect(serverWords('nope')).toBe('');
  });
});
