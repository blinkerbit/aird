// The arithmetic behind a poll: counts with the reader's picks, the leader,
// picking in single and multiple choice, closing, and pasted option lists.
import { describe, expect, it } from 'vitest';
import type { PollRecord } from './model';
import { isClosed, linesOf, needsVote, pick, pollMatches, slugFrom, tally, toPoll } from './model';

const poll = (extra: Record<string, unknown> = {}): PollRecord =>
  toPoll({
    id: 'p1',
    question: 'Where to eat?',
    slug: 'where-to-eat-ab12',
    organizer: 'ana',
    options: [
      { id: 'a', label: 'Dosa', others: 2 },
      { id: 'b', label: 'Pizza', others: 1 },
      { id: 'c', label: 'Thali', others: 0 },
    ],
    othersVoted: 3,
    myVotes: [],
    ...extra,
  });

describe('polls model', () => {
  it('counts others plus the reader, and shares of voters', () => {
    const before = tally(poll());
    expect(before.voters).toBe(3);
    expect(before.rows.map((row) => [row.votes, row.leading])).toEqual([
      [2, true],
      [1, false],
      [0, false],
    ]);
    const after = tally(poll(), ['b']);
    expect(after.voters).toBe(4);
    expect(after.rows.map((row) => row.votes)).toEqual([2, 2, 0]);
    expect(after.rows.filter((row) => row.leading).map((row) => row.option.label)).toEqual(['Dosa', 'Pizza']);
    expect(after.rows[1]).toMatchObject({ mine: true, share: 0.5 });
    expect(tally(poll({ options: [{ id: 'a', label: 'A' }], othersVoted: 0 })).rows[0]).toMatchObject({ votes: 0, share: 0, leading: false });
  });

  it('moves a single vote and toggles multiple picks in the poll order', () => {
    const single = poll();
    expect(pick(single, [], 'b')).toEqual(['b']);
    expect(pick(single, ['b'], 'c')).toEqual(['c']);
    expect(pick(single, ['b'], 'b')).toEqual([]);
    const multi = poll({ multi: true });
    expect(pick(multi, ['c'], 'a')).toEqual(['a', 'c']);
    expect(pick(multi, ['a', 'c'], 'a')).toEqual(['c']);
  });

  it('closes at its time, and waits for your vote until then', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(isClosed(poll({ closesAt: '2026-12-10T11:59:00Z' }), now)).toBe(true);
    expect(isClosed(poll({ closesAt: '2026-12-10T12:01:00Z' }), now)).toBe(false);
    expect(isClosed(poll(), now)).toBe(false);
    expect(needsVote(poll(), now)).toBe(true);
    expect(needsVote(poll({ myVotes: ['a'] }), now)).toBe(false);
    expect(needsVote(poll({ closesAt: '2026-12-09T00:00:00Z' }), now)).toBe(false);
  });

  it('finds polls by question, option, short name or organizer', () => {
    expect(pollMatches(poll(), 'thali')).toBe(true);
    expect(pollMatches(poll(), 'WHERE')).toBe(true);
    expect(pollMatches(poll(), 'ana')).toBe(true);
    expect(pollMatches(poll(), 'sushi')).toBe(false);
  });

  it('turns pasted lists into options and questions into short names', () => {
    expect(linesOf('- Dosa\n* Pizza\r\n3. Thali\n[x] Idli\n\n  Vada  ')).toEqual(['Dosa', 'Pizza', 'Thali', 'Idli', 'Vada']);
    expect(linesOf('-5 degrees')).toEqual(['-5 degrees']);
    expect(slugFrom('Where to eat on Friday?')).toBe('where-to-eat-on-friday');
    expect(slugFrom('A very long question that keeps going on')).toBe('a-very-long-question-that-ke');
    expect(slugFrom('???')).toBe('');
  });
});
