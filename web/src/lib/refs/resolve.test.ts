// Resolving: one batched request per frame, a minute's cache per person,
// refreshes on live frames and invalidateRefs, and the server's answer order.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import { configureRefs, type RefsHttp } from './config';
import { ensureResolved, invalidateRefs, peekRefEntry, primeRefs, refsChanged, resetRefCache, resolveNow, RESOLVE_TTL_MS } from './resolve';

interface Call {
  readonly url: string;
  readonly tokens: readonly RefToken[];
}

function fakeHttp(answer: (tokens: readonly RefToken[]) => unknown[] | Promise<unknown[]> = (tokens) => tokens.map(ok)) {
  const calls: Call[] = [];
  const http: RefsHttp = {
    get: () => Promise.reject(new Error('no get')),
    del: () => Promise.reject(new Error('no del')),
    post: async <T,>(url: string, json?: unknown) => {
      const tokens = (json as { tokens: RefToken[] }).tokens;
      calls.push({ url, tokens });
      return { items: await answer(tokens) } as T;
    },
  };
  return { http, calls };
}

function ok(token: RefToken): ResolvedRef {
  return { kind: token.kind, name: token.name, state: 'ok', canOpen: true, title: `Title of ${token.name}` };
}

const frame = () => new Promise((done) => setTimeout(done, 60));
const list = (name: string): RefToken => ({ kind: 'list', name });

beforeEach(() => {
  configureRefs({ user: 'ana' });
  resetRefCache();
});

afterEach(() => {
  vi.useRealTimers();
  configureRefs({ http: null, user: null });
  resetRefCache();
});

describe('resolve', () => {
  it('asks once per frame for everything asked in it, without repeats', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    ensureResolved([list('a'), list('b')]);
    ensureResolved([list('b'), { kind: 'person', name: 'ben' }]);
    await frame();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('/api/refs/resolve');
    expect(calls[0]!.tokens.map((token) => token.name)).toEqual(['a', 'b', 'ben']);
    expect(peekRefEntry(list('a'))).toMatchObject({ loading: false, value: { title: 'Title of a' } });
  });

  it('keeps answers for a minute, then asks again', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a')]);
    await resolveNow([list('a')]);
    expect(calls).toHaveLength(1);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + RESOLVE_TTL_MS + 1);
    await resolveNow([list('a')]);
    expect(calls).toHaveLength(2);
    spy.mockRestore();
  });

  it('force asks again at once (a peek checks access each time it opens)', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a')]);
    await resolveNow([list('a')], { force: true });
    expect(calls).toHaveLength(2);
  });

  it('splits more than 200 tokens into requests of 200', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    const many = Array.from({ length: 450 }, (_, at) => list(`l${at}`));
    const items = await resolveNow(many);
    expect(calls.map((call) => call.tokens.length)).toEqual([200, 200, 50]);
    expect(items[449]).toMatchObject({ name: 'l449', state: 'ok' });
  });

  it('starts empty for a different person', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a')]);
    configureRefs({ user: 'ben' });
    expect(peekRefEntry(list('a')).value).toBeNull();
    await resolveNow([list('a')]);
    expect(calls).toHaveLength(2);
  });

  it('matches answers by position, with old signs falling back (via)', async () => {
    const { http } = fakeHttp((tokens) =>
      tokens.map((token) =>
        token.name === 'mum' ? { kind: 'contact', name: 'mum', via: 'person', state: 'ok', canOpen: true, title: 'Mum' } : ok(token),
      ),
    );
    configureRefs({ http });
    const [mum, ben] = await resolveNow([
      { kind: 'person', name: 'mum' },
      { kind: 'person', name: 'ben' },
    ]);
    expect(mum).toMatchObject({ kind: 'contact', via: 'person', title: 'Mum' });
    expect(ben).toMatchObject({ kind: 'person', title: 'Title of ben' });
  });

  it('finds answers that moved (the server dropped a bad token) and hides what is missing', async () => {
    const { http } = fakeHttp((tokens) => tokens.slice(1).map(ok));
    configureRefs({ http });
    const [first, second] = await resolveNow([list('bad'), list('good')]);
    expect(first).toMatchObject({ state: 'hidden', title: '', canOpen: false });
    expect(second).toMatchObject({ state: 'ok', name: 'good' });
  });

  it('keeps the last answer when offline and says so', async () => {
    let fail = false;
    const { http } = fakeHttp((tokens) => {
      if (fail) throw Object.assign(new Error('offline'), { code: 'offline' });
      return tokens.map(ok);
    });
    configureRefs({ http });
    await resolveNow([list('a')]);
    fail = true;
    await resolveNow([list('a')], { force: true });
    expect(peekRefEntry(list('a'))).toMatchObject({ offline: true, failed: false, value: { title: 'Title of a' } });
  });

  it('rejects when there is no answer at all', async () => {
    const { http } = fakeHttp(() => {
      throw Object.assign(new Error('boom'), { code: 'internal' });
    });
    configureRefs({ http });
    await expect(resolveNow([list('a')])).rejects.toMatchObject({ code: 'internal' });
    expect(peekRefEntry(list('a'))).toMatchObject({ failed: true });
  });

  it('without an engine, says offline', async () => {
    configureRefs({ http: null });
    await expect(resolveNow([list('a')])).rejects.toMatchObject({ code: 'offline' });
  });

  it('invalidateRefs(kind) makes that kind out of date', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a'), { kind: 'poll', name: 'p' }]);
    invalidateRefs('poll');
    expect(peekRefEntry(list('a')).at).toBeGreaterThan(0);
    expect(peekRefEntry({ kind: 'poll', name: 'p' }).at).toBe(0);
    await resolveNow([list('a'), { kind: 'poll', name: 'p' }]);
    expect(calls[1]!.tokens).toEqual([{ kind: 'poll', name: 'p' }]);
  });

  it('a live frame on topic refs makes everything out of date', async () => {
    const { http } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a'), { kind: 'poll', name: 'p' }]);
    refsChanged({ Ref: 'x1' });
    expect(peekRefEntry(list('a')).at).toBe(0);
    expect(peekRefEntry({ kind: 'poll', name: 'p' }).at).toBe(0);
  });

  it('a frame naming kinds refreshes only those', async () => {
    const { http } = fakeHttp();
    configureRefs({ http });
    await resolveNow([list('a'), { kind: 'poll', name: 'p' }]);
    refsChanged({ kinds: ['poll'] });
    expect(peekRefEntry(list('a')).at).toBeGreaterThan(0);
    expect(peekRefEntry({ kind: 'poll', name: 'p' }).at).toBe(0);
  });

  it('primeRefs shows answers a screen already has', async () => {
    const { http, calls } = fakeHttp();
    configureRefs({ http });
    primeRefs([{ ...ok(list('a')), title: 'Groceries' }]);
    const [item] = await resolveNow([list('a')]);
    expect(item!.title).toBe('Groceries');
    expect(calls).toHaveLength(0);
  });

  it('an answer for the old person is dropped', async () => {
    let release: () => void = () => undefined;
    const { http } = fakeHttp((tokens) => new Promise((done) => (release = () => done(tokens.map(ok)))));
    configureRefs({ http });
    ensureResolved([list('a')]);
    await frame();
    configureRefs({ user: 'ben' });
    release();
    await frame();
    expect(peekRefEntry(list('a')).value).toBeNull();
  });
});
