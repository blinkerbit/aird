import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuerySpec } from '@engine';
import { idsOf, keysOf } from './everything';

// The server: one list of ids per account, answered a page at a time.
const fake = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[], ids: new Map<string, string[]>() }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    jmap: (calls: readonly (readonly [string, Record<string, unknown>])[]) => {
      const args = calls[0]?.[1] ?? {};
      fake.calls.push(args);
      const all = fake.ids.get(String(args.accountId)) ?? [];
      const from = Number(args.position);
      return Promise.resolve([{ ids: all.slice(from, from + Number(args.limit)), total: all.length }]);
    },
  }),
}));

const spec = (account: string): QuerySpec => ({ source: 'jmap', account, type: 'Email', filter: { inMailbox: 'inbox' }, sort: [{ property: 'receivedAt', isAscending: false }], args: { collapseThreads: true } });

beforeEach(() => {
  fake.calls.length = 0;
  fake.ids.clear();
});

describe('select everything', () => {
  it('pages through every id the query finds, up to the cap', async () => {
    fake.ids.set('a1', Array.from({ length: 2500 }, (_, at) => `e${at}`));
    const all = await idsOf(spec('a1'));
    expect(all.ids).toHaveLength(2500);
    expect(all.total).toBe(2500);
    expect(fake.calls.map((call) => [call.position, call.limit])).toEqual([
      [0, 1000],
      [1000, 1000],
      [2000, 1000],
    ]);
    expect(fake.calls[0]).toMatchObject({ accountId: 'a1', filter: { inMailbox: 'inbox' }, collapseThreads: true, calculateTotal: true });
    fake.calls.length = 0;
    const capped = await idsOf(spec('a1'), 1200);
    expect(capped.ids).toHaveLength(1200);
    expect(capped.total).toBe(2500);
    expect(fake.calls.map((call) => [call.position, call.limit])).toEqual([
      [0, 1000],
      [1000, 200],
    ]);
  });

  it('gathers row keys across accounts within one cap', async () => {
    fake.ids.set('a1', ['e1', 'e2']);
    fake.ids.set('a2', ['f1', 'f2', 'f3']);
    expect(await keysOf([spec('a1'), spec('a2')])).toEqual(['a1\ne1', 'a1\ne2', 'a2\nf1', 'a2\nf2', 'a2\nf3']);
    expect(await keysOf([spec('a1'), spec('a2')], 3)).toEqual(['a1\ne1', 'a1\ne2', 'a2\nf1']);
  });
});
