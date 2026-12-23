// The arithmetic behind a poll: counts with the reader's picks, the leader,
// picking in single and multiple choice, closing, and pasted option lists.
import { describe, expect, it } from 'vitest';
import type { PollRecord } from './model';
import { clearWinner, fullOrder, isClosed, linesOf, liveLeader, moved, needsVote, optionText, pick, picksMany, pollMatches, quorumLeft, slotOf, slugFrom, storedRanking, tally, toPoll, winnerOf } from './model';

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

describe('the Planner', () => {
  it('reads the kind, quorum, named voters, slots and the result, tolerant of odd fields', () => {
    expect(poll().kind).toBe('single');
    expect(poll({ multi: true }).kind).toBe('multi');
    expect(poll({ kind: 'bogus', multi: true }).kind).toBe('multi');
    const ranked = poll({ kind: 'ranked', quorum: 4, showVoters: true, myRanking: ['b', 'a', 7], decided: true, result: { winner: 'b', rounds: [{ counts: { a: 2, b: '3' }, out: 'a' }, 'odd'], decidedAt: '2026-12-01T00:00:00Z' } });
    expect(ranked).toMatchObject({ kind: 'ranked', quorum: 4, showVoters: true, myRanking: ['b', 'a'], decided: true });
    expect(ranked.result).toEqual({ winner: 'b', rounds: [{ counts: { a: 2, b: 0 }, out: 'a' }], decidedAt: '2026-12-01T00:00:00Z' });
    expect(winnerOf(ranked)?.label).toBe('Pizza');
    expect(poll({ quorum: 0 }).quorum).toBeNull();
    const time = poll({ kind: 'time', options: [{ id: 'a', label: '', others: 0, startsAt: '2027-01-05T10:00:00Z', endsAt: '2027-01-05T11:00:00Z', voters: ['ben'] }, { id: 'b', label: 'x', others: 0, startsAt: 'soon' }] });
    expect(time.options[0]).toMatchObject({ startsAt: '2027-01-05T10:00:00Z', voters: ['ben'] });
    expect(slotOf(time.options[0]!)).toEqual({ start: Date.parse('2027-01-05T10:00:00Z'), end: Date.parse('2027-01-05T11:00:00Z') });
    expect(slotOf(time.options[1]!)).toBeNull();
    expect(picksMany(time)).toBe(true);
    expect(optionText(time.options[0]!, 'en-GB', 'UTC')).toBe('Tue 5 Jan, 10:00–11:00');
    expect(optionText({ ...time.options[0]!, label: 'Room 2' }, 'en-GB', 'UTC')).toBe('Tue 5 Jan, 10:00–11:00 · Room 2');
    expect(optionText(time.options[1]!, 'en-GB', 'UTC')).toBe('x');
  });

  it('orders a ranking, moves an option and counts what a quorum still needs', () => {
    const ranked = poll({ kind: 'ranked', myRanking: ['c', 'gone'] });
    expect(storedRanking(ranked)).toEqual(['c']);
    expect(fullOrder(ranked, ['c'])).toEqual(['c', 'a', 'b']);
    // An old app's single pick is a one-option ranking.
    expect(storedRanking(poll({ kind: 'ranked', myVotes: ['b'] }))).toEqual(['b']);
    expect(moved(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moved(['a', 'b', 'c'], 0, 9)).toEqual(['b', 'c', 'a']);
    expect(quorumLeft(poll({ quorum: 5 }), 3)).toBe(2);
    expect(quorumLeft(poll({ quorum: 2 }), 3)).toBe(0);
    expect(quorumLeft(poll(), 3)).toBeNull();
  });

  it("reads an open ranked poll's count so far, and only from a ranked poll with votes", () => {
    const rounds = [
      { counts: { a: 1, b: 1, c: 1 }, out: 'c' },
      { counts: { a: 1, b: 2 }, out: null },
    ];
    const open = poll({ kind: 'ranked', liveResult: { winner: 'b', rounds } });
    expect(open.liveResult).toEqual({ winner: 'b', rounds, decidedAt: '' });
    expect(open.result).toBeNull();
    expect(liveLeader(open)).toEqual({ option: open.options[1], rounds });
    // Nobody voted yet, an old server (no field), another kind, a winner no longer on the poll: nothing to show.
    expect(liveLeader(poll({ kind: 'ranked', liveResult: { winner: null, rounds: [] } }))).toBeNull();
    expect(poll({ kind: 'ranked' }).liveResult).toBeNull();
    expect(liveLeader(poll({ kind: 'single', liveResult: { winner: 'b', rounds } }))).toBeNull();
    expect(liveLeader(poll({ kind: 'ranked', liveResult: { winner: 'gone', rounds } }))).toBeNull();
  });

  it('knows a clear winner from a tie or no votes', () => {
    const decided = (counts: Record<string, number>, winner: string | null) => poll({ kind: 'time', decided: true, result: { winner, rounds: winner ? [{ counts, out: null }] : [], decidedAt: '2026-12-01T00:00:00Z' } });
    expect(clearWinner(decided({ a: 1, b: 2, c: 0 }, 'b'))?.id).toBe('b');
    // A tie: the server's winner is the one listed first, but it isn't clear.
    expect(winnerOf(decided({ a: 2, b: 2, c: 0 }, 'a'))?.id).toBe('a');
    expect(clearWinner(decided({ a: 2, b: 2, c: 0 }, 'a'))).toBeNull();
    expect(clearWinner(decided({}, null))).toBeNull();
    expect(clearWinner(poll())).toBeNull();
  });
});
