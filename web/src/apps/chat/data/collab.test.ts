import { describe, expect, it, vi } from 'vitest';
import { collabHref, mentionTokens, quickList, quickMeet, quickPoll, triggerFromToken } from './collab';

const http = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@engine', async (original) => ({ ...(await original<Record<string, unknown>>()), getEngine: () => ({ http }) }));

describe('collab tokens', () => {
  it('reads the three sigils and the optional prefix', () => {
    expect(triggerFromToken('#groceries-dec')).toMatchObject({ sigil: '#', kind: 'list', query: 'groceries-dec', explicit: false });
    expect(triggerFromToken('$$poll:Lunch')).toMatchObject({ sigil: '$$', kind: 'poll', query: 'lunch', explicit: true });
    expect(triggerFromToken('//standup')).toMatchObject({ sigil: '//', kind: 'meet', query: 'standup' });
    expect(triggerFromToken('#')).toMatchObject({ kind: 'list', query: '' });
  });

  it('ignores issue numbers, other words and odd characters', () => {
    expect(triggerFromToken('#123')).toBeNull();
    expect(triggerFromToken('hello')).toBeNull();
    expect(triggerFromToken('#a_b')).toBeNull();
    expect(triggerFromToken('https://x')).toBeNull();
  });

  it('links only explicit tokens and names with a dash when sending', () => {
    const found = mentionTokens('see #groceries-dec, $$lunch and //meet:standup. #42 #todo');
    expect(found.map((f) => f.token)).toEqual(['#groceries-dec', '//meet:standup']);
  });

  it('starts a list from the composer and links it so the chat gets the card', async () => {
    http.post.mockResolvedValueOnce({ id: 'l1' }).mockResolvedValueOnce({ ref: { token: '#groceries' } });
    await quickList('c 1', ' Groceries ');
    expect(http.post.mock.calls).toEqual([
      ['/api/lists', { title: 'Groceries' }],
      ['/api/chat/conversations/c%201/refs', { kind: 'list', id: 'l1' }],
    ]);
  });

  it('starts a poll from the composer and links it so the chat gets the card', async () => {
    http.post.mockReset();
    http.post.mockResolvedValueOnce({ id: 'p1' }).mockResolvedValueOnce({ ref: { token: '$$lunch' } });
    await quickPoll('c 1', ' Lunch? ', [' Yes ', '', 'No']);
    expect(http.post.mock.calls).toEqual([
      ['/api/polls', { question: 'Lunch?', options: ['Yes', 'No'] }],
      ['/api/chat/conversations/c%201/refs', { kind: 'poll', id: 'p1' }],
    ]);
  });

  it('starts a meeting from the composer, links it to the chat and gives back its token', async () => {
    http.post.mockReset();
    http.post.mockResolvedValueOnce({ id: 'm1', slug: 'standup-a1b2' }).mockResolvedValueOnce({ ref: { token: '//standup-a1b2' } });
    expect(await quickMeet('c 1', ' Standup ')).toBe('//standup-a1b2');
    expect(http.post.mock.calls).toEqual([
      ['/api/meet', { title: 'Standup' }],
      ['/api/chat/conversations/c%201/refs', { kind: 'meet', id: 'm1' }],
    ]);
  });

  it('points each kind at its own section', () => {
    expect(collabHref('poll', 'p1')).toBe('/polls#p1');
    expect(collabHref('list', 'l 1')).toBe('/lists?id=l%201');
    expect(collabHref('meet', 'm1', 'standup-dec10')).toBe('/meet/standup-dec10');
    expect(collabHref('meet', 'm1')).toBe('/meet?id=m1');
  });
});
