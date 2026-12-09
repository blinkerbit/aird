// Both caches (IndexedDB and the memory fallback) behave the same.
import { describe, expect, it } from 'vitest';
import { createMemoryCache, deleteCacheDatabase, openIdbCache } from '@engine/cache';
import type { Cache, OutboxEntry } from '@engine/cache';

let users = 0;

const kinds: [string, () => Promise<Cache>][] = [
  [
    'IndexedDB',
    async () => {
      users += 1;
      return openIdbCache(`cache-${users}`);
    },
  ],
  ['memory', () => Promise.resolve(createMemoryCache())],
];

const record = (id: string, at: number, t = 'Email', a = 'jmap:a1') => ({ a, t, id, v: { id, subject: id }, at });

function entry(id: string): OutboxEntry {
  return {
    id,
    owner: 'tab1',
    source: 'jmap',
    account: 'a1',
    type: 'Email',
    update: { e1: { 'keywords/$seen': true } },
    before: { e1: { 'keywords/$seen': null } },
    label: null,
    createdAt: 1,
    notBefore: 1,
    status: 'pending',
    attempts: 0,
    error: null,
    checkConflicts: false,
  };
}

describe.each(kinds)('%s cache', (_kind, open) => {
  it('keeps records by account and type', async () => {
    const cache = await open();
    await cache.putRecords([record('e1', 1), record('e2', 2), record('e1', 3, 'Mailbox'), record('e1', 4, 'Email', 'jmap:a2')]);
    const rows = await cache.getRecords('jmap:a1', 'Email', ['e2', 'nope', 'e1']);
    expect(rows.map((row) => row?.id)).toEqual(['e2', undefined, 'e1']);
    await cache.deleteRecords('jmap:a1', 'Email', ['e2']);
    expect(await cache.getRecords('jmap:a1', 'Email', ['e2'])).toEqual([undefined]);
    await cache.clearType('jmap:a1', 'Email');
    expect(await cache.getRecords('jmap:a1', 'Email', ['e1'])).toEqual([undefined]);
    expect((await cache.getRecords('jmap:a1', 'Mailbox', ['e1']))[0]?.v).toEqual({ id: 'e1', subject: 'e1' });
    expect((await cache.getRecords('jmap:a2', 'Email', ['e1']))[0]?.id).toBe('e1');
    cache.close();
  });

  it('keeps queries, and drops them with their type', async () => {
    const cache = await open();
    await cache.putQuery({ a: 'jmap:a1', t: 'Email', k: 'q', ids: ['e1', null, 'e3'], total: 3, qs: 's1', at: 1 });
    expect(await cache.getQuery('jmap:a1', 'Email', 'q')).toMatchObject({ ids: ['e1', null, 'e3'], total: 3, qs: 's1' });
    await cache.clearType('jmap:a1', 'Email');
    expect(await cache.getQuery('jmap:a1', 'Email', 'q')).toBeUndefined();
    cache.close();
  });

  it('moves meta on only from the value expected', async () => {
    const cache = await open();
    expect(await cache.swapMeta('state:x', undefined, 's1')).toBe(true);
    expect(await cache.swapMeta('state:x', undefined, 's2')).toBe(false);
    expect(await cache.swapMeta('state:x', 's1', 's2')).toBe(true);
    await cache.putMeta('other', { a: 1 });
    expect(await cache.getMeta('state:x')).toBe('s2');
    expect(await cache.metaKeys('state:')).toEqual(['state:x']);
    await cache.deleteMeta('state:x');
    expect(await cache.getMeta('state:x')).toBeUndefined();
    cache.close();
  });

  it('keeps the outbox in order', async () => {
    const cache = await open();
    const first = await cache.outboxAdd(entry('c1'));
    const second = await cache.outboxAdd(entry('c2'));
    expect(second).toBeGreaterThan(first);
    await cache.outboxPut({ ...entry('c1'), seq: first, status: 'failed' });
    await cache.outboxDelete(second);
    expect(await cache.outboxAll()).toEqual([expect.objectContaining({ id: 'c1', seq: first, status: 'failed' })]);
    cache.close();
  });

  it('drops the oldest records beyond what it keeps', async () => {
    const cache = await open();
    await cache.putRecords([record('old', 1), record('mid', 2), record('new', 3)]);
    expect(await cache.prune(2)).toBe(1);
    const rows = await cache.getRecords('jmap:a1', 'Email', ['old', 'mid', 'new']);
    expect(rows.map((row) => row?.id)).toEqual([undefined, 'mid', 'new']);
    cache.close();
  });
});

describe('IndexedDB cache', () => {
  it('is gone after deleting its database', async () => {
    const first = await openIdbCache('wipe-me');
    await first.putRecords([record('e1', 1)]);
    first.close();
    await deleteCacheDatabase('wipe-me');
    const again = await openIdbCache('wipe-me');
    expect(await again.getRecords('jmap:a1', 'Email', ['e1'])).toEqual([undefined]);
    again.close();
  });
});
