// The blinks engine source: one record per ring, a state that carries each
// ring's digest so changes() can say which rings changed, and live frames.
import { describe, expect, it } from 'vitest';
import type { Http } from '@engine';
import source, { composeState, diffStates, ringRecords } from './source';
import type { Ring, RingsReply } from './source/wire';

const ring = (username: string, extra: Partial<Ring> = {}): Ring => ({
  username,
  name: username,
  avatarUrl: `/api/avatar/${username}`,
  count: 1,
  unseen: 1,
  seenAll: false,
  latestAt: 1000,
  muted: false,
  mine: false,
  ...extra,
});

function fakeHttp(replies: RingsReply[]): { http: Http; calls: string[] } {
  const calls: string[] = [];
  const get = <T,>(url: string): Promise<T> => {
    calls.push(url);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    return Promise.resolve(reply as T);
  };
  const fail = () => Promise.reject(new Error('not used'));
  return { http: { get, request: fail, post: fail, put: fail, patch: fail, del: fail, xsrf: () => 'x' } as Http, calls };
}

const before: RingsReply = { me: ring('ana', { mine: true, seenAll: true, unseen: 0, views: 2 }), rings: [ring('ben'), ring('cleo')], state: 's1' };
const after: RingsReply = { me: null, rings: [ring('ben', { unseen: 0, seenAll: true }), ring('dee')], state: 's2' };

describe('blinks source', () => {
  it('lists your ring first, then the others as the server ordered them', () => {
    expect(ringRecords(before).map((record) => record.id)).toEqual(['ana', 'ben', 'cleo']);
    expect(ringRecords({ ...before, me: null }).map((record) => record.id)).toEqual(['ben', 'cleo']);
  });

  it('works out created, updated and destroyed rings between two states', () => {
    expect(diffStates(composeState(before), composeState(after))).toEqual({ created: ['dee'], updated: ['ben'], destroyed: ['ana', 'cleo'] });
    expect(diffStates(composeState(before), composeState(before))).toEqual({ created: [], updated: [], destroyed: [] });
    expect(diffStates('~nonce', composeState(after))).toBeNull();
    expect(diffStates('{"s":1}', composeState(after))).toBeNull();
  });

  it('answers query and get from one call, and changes from a fresh one', async () => {
    const { http, calls } = fakeHttp([before, after]);
    const ctx = { http };
    const query = await source.query!(ctx, { account: 'me', type: 'BlinkRing', position: 0, limit: 2, withRecords: true });
    expect(query).toMatchObject({ ids: ['ana', 'ben'], position: 0, total: 3, canCalculateChanges: false });
    expect(query.records?.list.map((record) => record.id)).toEqual(['ana', 'ben']);
    const got = await source.get(ctx, { account: 'me', type: 'BlinkRing', ids: ['cleo', 'zed'] });
    expect(got.list.map((record) => record.id)).toEqual(['cleo']);
    expect(got.notFound).toEqual(['zed']);
    expect(calls).toHaveLength(1);
    const changed = await source.changes!(ctx, { account: 'me', type: 'BlinkRing', sinceState: composeState(before) });
    expect(changed).toMatchObject({ created: ['dee'], updated: ['ben'], destroyed: ['ana', 'cleo'], hasMore: false, newState: composeState(after) });
    expect(calls).toHaveLength(2);
    await expect(source.changes!(ctx, { account: 'me', type: 'BlinkRing', sinceState: 'garbage' })).rejects.toMatchObject({ code: 'cannot_calculate_changes' });
  });

  it('takes live frames on topic blinks', () => {
    expect(source.topics?.('me')).toEqual(['blinks']);
    expect(source.fromLive?.({ type: 'live_state', topic: 'blinks', accountId: 'me', changed: { Blink: '~abc' }, at: 1 })).toEqual({ account: 'me', changed: { BlinkRing: '~abc' } });
    expect(source.fromLive?.({ type: 'live_state', topic: 'lists', accountId: 'me', changed: { Blink: '~abc' }, at: 1 })).toBeNull();
    expect(source.fromLive?.({ type: 'live_state', topic: 'blinks', accountId: 'me', changed: { Other: 'x' }, at: 1 })).toBeNull();
  });
});
