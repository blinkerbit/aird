import { describe, expect, it } from 'vitest';
import { collabHref, mentionTokens, triggerFromToken } from './collab';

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

  it('points each kind at its own section', () => {
    expect(collabHref('poll', 'p1')).toBe('/polls#p1');
    expect(collabHref('list', 'l 1')).toBe('/lists?id=l%201');
    expect(collabHref('meet', 'm1', 'standup-dec10')).toBe('/meet/standup-dec10');
    expect(collabHref('meet', 'm1')).toBe('/meet?id=m1');
  });
});
