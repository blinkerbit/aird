import { describe, expect, it } from 'vitest';
import type { Http } from '@engine';
import { isEngineError } from '@engine';
import source from '../source';

function fakeHttp(reply: unknown, seen: { url?: string; body?: unknown }[]): Http {
  const post = <T,>(url: string, body?: unknown): Promise<T> => {
    seen.push({ url, body });
    return Promise.resolve(reply as T);
  };
  const fail = () => Promise.reject(new Error('unused'));
  return { request: fail, get: fail, post, put: fail, patch: fail, del: fail, xsrf: () => '' };
}

describe('lists source', () => {
  it('turns an unknown state into a reload', async () => {
    const seen: { url?: string; body?: unknown }[] = [];
    const ctx = { http: fakeHttp({ cannotCalculateChanges: true, newState: 'x' }, seen) };
    const failure = await source.changes?.(ctx, { account: 'me', type: 'List', sinceState: 'old' }).catch((error: unknown) => error);
    expect(isEngineError(failure) && failure.code).toBe('cannot_calculate_changes');
    const moved = await source.queryChanges?.(ctx, { account: 'me', type: 'List', sinceQueryState: 'old' }).catch((error: unknown) => error);
    expect(isEngineError(moved) && moved.code).toBe('cannot_calculate_changes');
    expect(seen.map((call) => call.url)).toEqual(['/api/next/lists/changes', '/api/next/lists/queryChanges']);
  });

  it('maps changes and sends when a change left the device', async () => {
    const seen: { url?: string; body?: unknown }[] = [];
    const ctx = { http: fakeHttp({ oldState: 'a', newState: 'b', hasMoreChanges: false, created: [], updated: ['1'], destroyed: [] }, seen) };
    const result = await source.changes?.(ctx, { account: 'L1', type: 'ListItem', sinceState: 'a' });
    expect(result).toEqual({ oldState: 'a', newState: 'b', hasMore: false, created: [], updated: ['1'], destroyed: [] });
    await source.set?.(ctx, { account: 'L1', type: 'ListItem', update: { '1': { text: 'x', editedAt: 5 } } });
    const body = seen[1]?.body as Record<string, unknown>;
    expect(body['account']).toBe('L1');
    expect(typeof body['sentAt']).toBe('number');
  });

  it('reads live frames for its topic only', () => {
    const frame = { type: 'live_state' as const, topic: 'lists', accountId: 'L1', changed: { ListItem: 's2' }, at: 1 };
    expect(source.fromLive?.(frame)).toEqual({ account: 'L1', changed: { ListItem: 's2' } });
    expect(source.fromLive?.({ ...frame, topic: 'mail' })).toBeNull();
    expect(source.topics?.('L1')).toEqual(['lists']);
  });
});
