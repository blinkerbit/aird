// Tags as '#' references (refs.ts, refs-peek.tsx): your tags, the ones
// shared with you and the automatic ones as suggestions, named as tokens;
// the peek's colour, count, owner and Open.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import type * as Shell from '@shell';
import { navigate } from '@shell';
import type { Overview } from './data/api';
import kinds, { autoKeyOf, forgetTagOverview, searchTags, tagHref, tagsOf } from './refs';
import TagPeek from './refs-peek';

vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof Shell>()), navigate: vi.fn() }));

const counts = (files = 0, lists = 0, polls = 0, meetings = 0) => ({ files, lists, polls, meetings });

const OVERVIEW: Overview = {
  tags: [
    { id: 1, name: 'Holiday plans', color: 'teal', people: [], counts: counts(3, 1), createdAt: '', updatedAt: '' } as unknown as Overview['tags'][number],
    { id: 2, name: 'Home', color: 'red', people: [], counts: counts(), createdAt: '', updatedAt: '' } as unknown as Overview['tags'][number],
  ],
  shared: [{ id: 5, name: 'Hiring', owner: 'ben', color: 'blue', counts: counts(0, 2) }],
  abac: [],
  auto: [
    { key: 'screenshot', kinds: ['file'], history: false, computed: false, on: true, adminOff: false, count: 4, color: 'violet', tagId: 9 },
    { key: 'photo', kinds: ['file'], history: false, computed: false, on: true, adminOff: false, count: 0, color: 'neutral', tagId: null },
    { key: 'voice-note', kinds: ['file'], history: false, computed: false, on: false, adminOff: false, count: 2, color: 'neutral', tagId: 11 },
  ],
};

const tagKind = kinds[0]!;
let fake: FakeJmap;
let refs: FakeRefs | null = null;

beforeEach(() => {
  fake = new FakeJmap();
  fake.route('GET', '/api/next/tags', () => OVERVIEW);
  startTestEngine({ server: fake });
  forgetTagOverview();
  refs = setupFakeRefs({ kinds: [tagKind] });
});

afterEach(() => {
  refs?.cleanup();
  refs = null;
  stopEngine();
});

describe('tag suggestions', () => {
  it('lists yours, shared ones and the automatic ones that are on, named as tokens', () => {
    expect(tagsOf(OVERVIEW).map((tag) => [tag.id, tag.title, tag.owner ?? '', tag.autoKey ?? ''])).toEqual([
      [1, 'Holiday plans', '', ''],
      [2, 'Home', '', ''],
      [5, 'Hiring', 'ben', ''],
      [9, 'Screenshot', '', 'screenshot'],
    ]);
    const found = searchTags(OVERVIEW, 'h', 10);
    expect(found.map((option) => [option.id, option.name, option.subtitle])).toEqual([
      ['1', 'holiday-plans', '4 items'],
      ['2', 'home', 'Nothing yet'],
      ['5', 'hiring', 'From ben · 2 items'],
      // "Screenshot" has an h too, further in.
      ['9', 'screenshot', 'Automatic · 4 items'],
    ]);
  });

  it('matches the token name or the shown name, best first; the automatic ones by their name', () => {
    expect(searchTags(OVERVIEW, 'holiday-p', 10).map((option) => option.id)).toEqual(['1']);
    expect(searchTags(OVERVIEW, 'Holiday plans', 10).map((option) => option.id)).toEqual(['1']);
    expect(searchTags(OVERVIEW, 'hom', 10).map((option) => option.id)).toEqual(['2']);
    const auto = searchTags(OVERVIEW, 'screen', 10);
    expect(auto).toEqual([{ kind: 'tag', id: '9', title: 'Screenshot', subtitle: 'Automatic · 4 items', icon: 'sparkles', name: 'screenshot' }]);
  });

  it('shows the most used for the sign alone, leaving out automatic ones on nothing', () => {
    expect(searchTags(OVERVIEW, '', 3).map((option) => option.id)).toEqual(['1', '9', '5']);
  });

  it('searches through the overview, read once a minute at most', async () => {
    const read = vi.fn(() => OVERVIEW);
    fake.route('GET', '/api/next/tags', read);
    forgetTagOverview();
    expect((await tagKind.search('hir', { limit: 5, signal: new AbortController().signal })).map((option) => option.id)).toEqual(['5']);
    await tagKind.search('hol', { limit: 5, signal: new AbortController().signal });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await tagKind.name({ kind: 'tag', id: '1', title: 'Holiday plans', name: 'holiday-plans' })).toBe('holiday-plans');
    expect(await tagKind.name({ kind: 'tag', id: '1', title: 'Holiday plans' })).toBe('holiday-plans');
  });

  it('goes to the tag in Tags', () => {
    const item: ResolvedRef = { kind: 'tag', name: 'home', state: 'ok', canOpen: true, title: 'Home', entity: { kind: 'tags.tag', id: '2', url: '/tags?tag=2' } };
    expect(tagHref(item)).toBe('/tags?tag=2');
    expect(tagHref({ ...item, entity: { kind: 'tags.tag', id: 'x', url: '/tags?tag=x' } })).toBe('/tags?tag=x');
    expect(autoKeyOf('✦screenshot')).toBe('screenshot');
    expect(autoKeyOf('✦screenshot 2')).toBe('screenshot');
    expect(autoKeyOf('Home')).toBe('');
  });
});

describe('a tag’s peek', () => {
  const item = (id: string, title: string, items: number, owner = 'ana'): ResolvedRef => ({ kind: 'tag', name: 'x', state: 'ok', canOpen: true, title, owner, entity: { kind: 'tags.tag', id, url: `/tags?tag=${id}` }, live: { items } });

  it('shows the tag in its colour, how many and what, and Open goes to it', async () => {
    const { container } = render(<TagPeek item={item('1', 'Holiday plans', 4)} onOpenLarge={() => undefined} compact />);
    expect(screen.getByText('4 items')).toBeTruthy();
    await waitFor(() => expect(container.querySelector('.kit-chip.kit-tone-teal')).toBeTruthy());
    expect(screen.getByText('3 files')).toBeTruthy();
    expect(screen.getByText('1 list')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/tags?tag=1'));
  });

  it('says whose a shared tag is', async () => {
    render(<TagPeek item={item('5', 'Hiring', 2, 'ben')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('From ben')).toBeTruthy();
  });

  it('shows an automatic tag as its ✦ chip with its translated name', async () => {
    const { container } = render(<TagPeek item={item('9', '✦screenshot', 4)} onOpenLarge={() => undefined} compact />);
    await waitFor(() => expect(container.querySelector('.tags-chip-auto')).toBeTruthy());
    expect(container.querySelector('.tags-chip-auto')?.textContent).toBe('Screenshot');
    expect(container.querySelector('.tags-chip-auto')?.getAttribute('title')).toBe('Automatic tag');
  });
});
