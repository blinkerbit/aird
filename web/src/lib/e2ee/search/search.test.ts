// The on-device index: words and prefixes, accent folding, ranking, filters,
// removal, and that nothing readable is stored.
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, wipeStore } from '../store';
import { forgetSearchKeys, search } from './index';
import { docTokens, queryTokens, words } from './tokens';

beforeEach(async () => {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  forgetSearchKeys();
  await wipeStore();
});

describe('tokens', () => {
  it('folds accents and case and makes 2–10 character prefixes', () => {
    expect(words('Crème Brûlée, São-Paulo 42')).toEqual(['creme', 'brulee', 'sao', 'paulo', '42']);
    expect(docTokens('Internationalisation a')).toEqual(['in', 'int', 'inte', 'inter', 'intern', 'interna', 'internat', 'internati', 'internatio']);
    expect(queryTokens('INTERNATIONAL x')).toEqual(['internatio']);
  });
});

describe('search', () => {
  const doc = (id: string, text: string, at: number, extra: Partial<{ space: string; kind: string; title: string }> = {}) => ({
    id,
    space: extra.space ?? 'list:a',
    kind: extra.kind ?? 'lists.item',
    text,
    at,
    url: `/lists/a#${id}`,
    ...(extra.title ? { title: extra.title } : {}),
  });

  it('finds by prefix, ranks by matched words then recency, filters by kind', async () => {
    await search.put(doc('1', 'buy oat milk', 100));
    await search.put(doc('2', 'milk the cow', 300));
    await search.put(doc('3', 'oat milk latte', 200, { kind: 'chat.message', space: 'chat:c' }));
    const hits = await search.query('oat mil');
    expect(hits.map((h) => h.id)).toEqual(['3', '1', '2']);
    expect(hits[0]).toMatchObject({ score: 2, text: 'oat milk latte', url: '/lists/a#3' });
    expect((await search.query('milk', { kinds: ['lists.item'] })).map((h) => h.id)).toEqual(['2', '1']);
    expect((await search.query('milk', { limit: 1 })).map((h) => h.id)).toEqual(['2']);
    expect(await search.query('x')).toEqual([]);
  });

  it('finds titles and accented words', async () => {
    await search.put(doc('t', 'body text', 1, { title: 'Crème brûlée recipe' }));
    expect((await search.query('creme')).map((h) => h.id)).toEqual(['t']);
    expect((await search.query('BRÛL')).map((h) => h.id)).toEqual(['t']);
  });

  it('replaces, removes one, removes a space, clears', async () => {
    await search.put(doc('1', 'apples', 1));
    await search.put(doc('1', 'pears', 2));
    expect(await search.query('apples')).toEqual([]);
    expect((await search.query('pears')).map((h) => h.id)).toEqual(['1']);
    await search.put(doc('2', 'pears too', 3, { space: 'list:b' }));
    await search.remove('1');
    expect((await search.query('pears')).map((h) => h.id)).toEqual(['2']);
    await search.removeSpace('list:b');
    expect(await search.query('pears')).toEqual([]);
    await search.put(doc('3', 'plums', 4));
    await search.clear();
    expect(await search.query('plums')).toEqual([]);
  });

  it('stores nothing readable', async () => {
    await search.put(doc('secret-id', 'confidential salary numbers', 1, { space: 'list:private' }));
    const raw = JSON.stringify(await (await db()).getAll('search'));
    for (const word of ['secret', 'confidential', 'salary', 'private', 'list:']) expect(raw).not.toContain(word);
  });
});
