// End-to-end items in search: the device's index is asked beside the server,
// hits are merged with nothing twice and each says its section, the command
// bar gets them with the file offers, and the Search screen lists them above
// the file results. With the e2ee flag off none of it runs.
import { cleanup, screen } from '@testing-library/preact';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SearchHit } from '@contracts/search';
import { fakeSockets } from '@engine/testing';
import { deviceHits, hitOfDoc, mergeHits } from './data/device';
import { forgetSearch } from './data/run';
import { flags, renderScreen, warmUp } from './fixtures';

vi.mock('@shell', async (importOriginal) => (await import('./fixtures')).mockShell(await importOriginal()));

const docs = [
  { id: 'line:k1', space: 'list:L9', kind: 'line', title: 'Secret plans', text: 'Buy cake\nfrom the bakery', at: 2_000, url: '/lists?id=L9&note=k1', score: 2 },
  { id: 'poll:P9', space: 'poll:P9', kind: 'poll', title: 'Cake or flowers?', text: 'Cake or flowers?\nCake\nFlowers', at: 1_000, url: '/polls?id=P9', score: 1 },
  { id: 'meet:M1', space: 'meet:M1', kind: 'meet', title: 'Cake tasting', text: 'Cake tasting', at: 500, url: '/meet/M1', score: 1 },
  { id: 'x:1', space: 'x:1', kind: 'mystery', title: 'Cake?', text: 'Cake?', at: 100, url: '/x/1', score: 1 },
  { id: 'chat:m7', space: 'chat:c1', kind: 'chat', title: 'Family', text: 'Who brings the cake?', at: 3_000, url: '/chat?c=c1&m=m7', score: 1 },
];
const query = vi.fn((_text: string, _opts?: unknown) => Promise.resolve(docs));
vi.mock('@kit/e2ee/lib', () => ({ loadE2EE: () => Promise.resolve({ search: { query } }) }));

describe('end-to-end items in search', () => {
  beforeAll(warmUp);
  beforeEach(() => {
    query.mockClear();
    for (const key of Object.keys(flags)) delete flags[key];
  });
  afterEach(() => {
    cleanup();
    forgetSearch();
  });

  it('labels each device hit with its section, and opens it where it lives', () => {
    const line = hitOfDoc(docs[0]!);
    expect(line).toMatchObject({ title: 'Buy cake', ref: { kind: 'lists.item', id: 'k1', url: '/lists?id=L9&note=k1' }, icon: 'check' });
    expect(line.subtitle).toBe('Lists · Secret plans · end-to-end');
    expect(hitOfDoc(docs[1]!)).toMatchObject({ title: 'Cake or flowers?', subtitle: 'Polls · end-to-end', ref: { kind: 'polls.poll', id: 'P9' } });
    expect(hitOfDoc(docs[3]!).subtitle).toBe('Encrypted item · end-to-end');
  });

  it('labels an Encrypted storage file by its name, under Encrypted storage', () => {
    const file = { id: 'vault:ana/f1/o1', space: 'vault:ana/f1', kind: 'vault', title: 'plan.pdf', text: 'cake budget', at: 10, url: '/files/.aird-vault/f1', score: 1 };
    expect(hitOfDoc(file)).toMatchObject({ title: 'plan.pdf', subtitle: 'Encrypted storage · end-to-end', icon: 'lock', ref: { kind: 'files.path' } });
  });

  it('shows a chat hit as the message, with its chat under it', () => {
    expect(hitOfDoc(docs[4]!)).toMatchObject({
      title: 'Who brings the cake?',
      subtitle: 'Chat · Family · end-to-end',
      ref: { kind: 'chat.message', id: 'm7', url: '/chat?c=c1&m=m7' },
      icon: 'message',
    });
    // A conversation name that didn't open is left out, never shown sealed.
    const sealedName = { ...docs[4]!, title: 'e2e1.1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBB' };
    expect(hitOfDoc(sealedName).subtitle).toBe('Chat · end-to-end');
    // The server's copy of the same message wins, so it shows once.
    const server: SearchHit[] = [{ ref: { kind: 'chat.message', id: 'm7', url: '/chat?c=c1&m=m7' }, title: 'Who brings the cake?', score: 0.5 }];
    expect(mergeHits(server, [hitOfDoc(docs[4]!)]).filter((hit) => hit.ref.id === 'm7')).toHaveLength(1);
  });

  it('merges server and device hits with nothing twice, best first', () => {
    const server: SearchHit[] = [{ ref: { kind: 'polls.poll', id: 'P9', url: '/polls?id=P9' }, title: 'Cake or flowers?', score: 0.95 }];
    const merged = mergeHits(server, docs.map(hitOfDoc));
    expect(merged.filter((hit) => hit.ref.id === 'P9')).toHaveLength(1);
    expect(merged[0]?.title).toBe('Cake or flowers?');
    expect(merged.map((hit) => hit.ref.id)).toEqual(['P9', 'k1', 'm7', 'M1', 'x:1']);
  });

  it('asks nothing with the e2ee flag off', async () => {
    expect(await deviceHits('cake', { limit: 10 })).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('gives the command bar device hits beside the file offers', async () => {
    flags['e2ee'] = true;
    const provider = (await import('./search')).default;
    const hits = await provider.search(null, 'cake', { limit: 10, signal: new AbortController().signal });
    expect(query).toHaveBeenCalledWith('cake', { limit: 10 });
    expect(hits.some((hit) => hit.ref.kind === 'lists.item')).toBe(true);
    expect(hits.some((hit) => hit.ref.kind === 'files.path' && hit.title.includes('Search inside files'))).toBe(true);
  });

  it('lists them on the Search screen above the file results', async () => {
    flags['e2ee'] = true;
    const sockets = fakeSockets();
    await renderScreen('/search?q=cake');
    expect(await screen.findByRole('region', { name: 'End-to-end, on this device' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Buy cake' }).getAttribute('href')).toBe('/lists?id=L9&note=k1');
    expect(screen.getByText('Polls · end-to-end')).toBeTruthy();
    sockets.restore();
  });
});
