// The /api/refs calls: their bodies, their answers, and the /r/ path.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureRefs, type RefsHttp } from './config';
import { askAccess, copyReference, linkedFrom, nameFor, refKindOf, refPath, serverName, setUses, shareRef } from './api';
import { resetRefCache } from './resolve';

const posts: Array<{ url: string; body: unknown }> = [];
const gets: Array<{ url: string; query: unknown }> = [];
let answer: unknown = {};

const http: RefsHttp = {
  get: <T,>(url: string, options?: { readonly query?: unknown }) => {
    gets.push({ url, query: options?.query });
    return Promise.resolve(answer as T);
  },
  post: <T,>(url: string, body?: unknown) => {
    posts.push({ url, body });
    return Promise.resolve(answer as T);
  },
  del: <T,>() => Promise.resolve({} as T),
};

beforeEach(() => {
  posts.length = 0;
  gets.length = 0;
  answer = {};
  configureRefs({ http, user: 'ana' });
});

afterEach(() => {
  configureRefs({ http: null, user: null });
  resetRefCache();
  vi.unstubAllGlobals();
});

describe('refs api', () => {
  it('refPath encodes each part, a line in two', () => {
    expect(refPath({ kind: 'list', name: 'groceries-ab12' })).toBe('/r/list/groceries-ab12');
    expect(refPath({ kind: 'line', name: 'groceries/milk-ab12' })).toBe('/r/line/groceries/milk-ab12');
    expect(refPath({ kind: 'tag', name: 'café' })).toBe('/r/tag/caf%C3%A9');
  });

  it('refKindOf maps EntityKinds', () => {
    expect(refKindOf('lists.list')).toBe('list');
    expect(refKindOf('mail.email')).toBe('mail');
    expect(refKindOf('mail.mailbox')).toBeNull();
  });

  it('nameFor asks the registry and builds the token', async () => {
    answer = { kind: 'mail', name: 'invoice-1a2b' };
    const named = await nameFor({ kind: 'mail', id: 'M1', accountId: 'a1', title: 'Invoice' });
    expect(posts[0]).toEqual({ url: '/api/refs/names', body: { kind: 'mail', id: 'M1', accountId: 'a1', title: 'Invoice' } });
    expect(named).toEqual({ kind: 'mail', name: 'invoice-1a2b', token: '>>invoice-1a2b' });
    answer = {};
    await expect(serverName({ kind: 'mail', id: 'M2', title: 'x' })).rejects.toThrow();
  });

  it('askAccess, setUses and shareRef send what the server reads', async () => {
    await askAccess({ kind: 'list', name: 'groceries' });
    await setUses({ kind: 'chat.conversation', id: 'c1', message: 'm1' }, [{ kind: 'poll', name: 'trip' }], ['ben']);
    answer = { id: 's1' };
    const id = await shareRef({ token: { kind: 'mail', name: 'invoice-1a2b' }, place: { kind: 'chat.conversation', id: 'c1' }, snapshot: { subject: 'x' } });
    expect(posts).toEqual([
      { url: '/api/refs/access', body: { kind: 'list', name: 'groceries' } },
      { url: '/api/refs/uses', body: { place: { kind: 'chat.conversation', id: 'c1', message: 'm1' }, tokens: [{ kind: 'poll', name: 'trip' }], audience: ['ben'] } },
      { url: '/api/refs/shares', body: { kind: 'mail', name: 'invoice-1a2b', place: { kind: 'chat.conversation', id: 'c1' }, snapshot: { subject: 'x' } } },
    ]);
    expect(id).toBe('s1');
  });

  it('linkedFrom keeps only in-app links', async () => {
    answer = { places: [
      { place_kind: 'chat.conversation', place_id: 'c1', title: 'Family', url: '/chat?c=c1' },
      { place_kind: 'x', place_id: 'y', title: 'Elsewhere', url: 'https://evil.example/' },
    ] };
    const places = await linkedFrom({ kind: 'list', name: 'groceries' });
    expect(gets[0]).toEqual({ url: '/api/refs/linked', query: { kind: 'list', name: 'groceries' } });
    expect(places.map((place) => place.title)).toEqual(['Family']);
  });

  it('copyReference writes the token, and a link where HTML is taken', async () => {
    const write = vi.fn(() => Promise.resolve());
    const writeText = vi.fn(() => Promise.resolve());
    class FakeItem {
      constructor(readonly data: Record<string, Blob>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeItem);
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
    await copyReference({ kind: 'list', name: 'groceries' }, 'Groceries', 'https://example.net');
    const item = (write.mock.calls[0] as unknown as [FakeItem[]])[0][0]!;
    expect(await item.data['text/plain']!.text()).toBe('$$groceries');
    expect(await item.data['text/html']!.text()).toBe('<a href="https://example.net/r/list/groceries">$$ Groceries</a>');
    await copyReference({ kind: 'list', name: 'groceries' });
    expect(writeText).toHaveBeenCalledWith('$$groceries');
  });
});
