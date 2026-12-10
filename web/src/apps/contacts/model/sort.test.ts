import { describe, expect, it } from 'vitest';
import type { CardFields } from './card';
import { letterGroups, letterOf, sortCards, sortKey } from './sort';

const person = (given: string, family: string): CardFields => ({
  name: { components: [{ kind: 'given', value: given }, { kind: 'surname', value: family }], isOrdered: true },
});

const CARDS: CardFields[] = [
  person('Priya', 'Nair'),
  person('Ben', 'Brooks'),
  { name: { full: 'Émile Zola' } },
  { kind: 'org', name: { full: 'The Weekly Harbour' } },
  person('Ana', 'Zeller'),
  { name: { full: '42 Taxis' } },
  { emails: { e1: { address: 'nobody@example.com' } } },
  { notes: { n1: { note: 'Nothing else' } } },
];

describe('sorting and A–Z groups', () => {
  it('sorts by first name with accents next to their letter, digits after the letters and no-name cards last', () => {
    const sorted = sortCards(CARDS, 'first', 'en');
    expect(sorted.map((entry) => entry.key)).toEqual(['Ana Zeller', 'Ben Brooks', 'Émile Zola', 'nobody@example.com', 'Priya Nair', 'The Weekly Harbour', '42 Taxis', '']);
    expect(sorted.map((entry) => entry.letter)).toEqual(['A', 'B', 'E', 'N', 'P', 'T', '#', '#']);
  });

  it('sorts by last name, guessing the surname from a full name but not for organisations', () => {
    expect(sortKey(person('Ben', 'Brooks'), 'last')).toBe('Brooks Ben');
    expect(sortKey({ name: { full: 'Émile Zola' } }, 'last')).toBe('Zola Émile');
    expect(sortKey({ kind: 'org', name: { full: 'The Weekly Harbour' } }, 'last')).toBe('The Weekly Harbour');
    expect(sortKey({ name: { full: '42 Taxis' } }, 'last')).toBe('42 Taxis');
    const sorted = sortCards(CARDS, 'last', 'en');
    expect(sorted.map((entry) => entry.key)).toEqual(['Brooks Ben', 'Nair Priya', 'nobody@example.com', 'The Weekly Harbour', 'Zeller Ana', 'Zola Émile', '42 Taxis', '']);
  });

  it('groups by letter with each letter’s first row and size', () => {
    const groups = letterGroups(sortCards(CARDS, 'first', 'en'));
    expect(groups).toEqual([
      { letter: 'A', start: 0, count: 1 },
      { letter: 'B', start: 1, count: 1 },
      { letter: 'E', start: 2, count: 1 },
      { letter: 'N', start: 3, count: 1 },
      { letter: 'P', start: 4, count: 1 },
      { letter: 'T', start: 5, count: 1 },
      { letter: '#', start: 6, count: 2 },
    ]);
    expect(letterOf('ångström')).toBe('A');
    expect(letterOf('+44 20')).toBe('#');
  });
});
