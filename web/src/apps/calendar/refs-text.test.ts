// References in event descriptions, as stored: written out as text and links
// (linkRefsInText) so other calendar apps can read them, and read back into
// tokens by Aird (unlinkRefs). Also an event's targets and snapshots.
import { describe, expect, it } from 'vitest';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import { linkRefsInText } from '@lib/refs/mail';
import { descriptionTokens, eventSnapshot, eventTarget, hasRefLinks, instanceAt, snapshotSpan, targetId, unlinkRefs } from './model/refs';
import type { CalendarEvent } from './model/types';

const ORIGIN = 'https://aird.example';
const ORIGINS = [ORIGIN];

const ok = (kind: ResolvedRef['kind'], name: string, title: string): ResolvedRef => ({ kind, name, title, state: 'ok', canOpen: true });

const ITEMS = new Map<string, ResolvedRef>(
  [
    ok('event', 'budget-sync-ab12', 'Budget sync'),
    ok('list', 'groceries', 'Groceries, weekly'),
    ok('person', 'ravi', 'Ravi Kumar'),
    ok('line', 'groceries/milk-1a2b', 'Milk'),
    { ...ok('mail', 'invoice-9f9f', 'Invoice'), state: 'gone' as const },
  ].map((item) => [`${item.kind}:${item.name}`, item]),
);

const titleOf = (token: RefToken) => ITEMS.get(`${token.kind}:${token.name}`)?.title;
const link = (text: string) => linkRefsInText(text, ITEMS, ORIGIN);
const back = (text: string, titles: (token: RefToken) => string | null | undefined = titleOf) => unlinkRefs(text, titles, ORIGINS);

describe('references written out in a description', () => {
  it('read back as the same tokens, every kind', () => {
    const text = 'Agenda: !!budget-sync-ab12 then $$groceries; ask @ravi about $$groceries/milk-1a2b\n• done';
    const stored = link(text);
    expect(stored).toBe(
      'Agenda: Budget sync (event) <https://aird.example/r/event/budget-sync-ab12> then Groceries, weekly (list) <https://aird.example/r/list/groceries>; ' +
        'ask @Ravi Kumar <https://aird.example/r/person/ravi> about Milk (list line) <https://aird.example/r/line/groceries/milk-1a2b>\n• done',
    );
    expect(hasRefLinks(stored, ORIGINS)).toBe(true);
    expect(back(stored)).toBe(text);
    expect(descriptionTokens(back(stored)).map((token) => token.name)).toEqual(['budget-sync-ab12', 'groceries', 'ravi', 'groceries/milk-1a2b']);
  });

  it('find a label after a rename, by its word, back to the nearest separator', () => {
    const stored = link('Agenda: !!budget-sync-ab12, then lunch');
    // Renamed since: the old label is still in the text.
    expect(back(stored, () => 'Budget review')).toBe('Agenda: !!budget-sync-ab12, then lunch');
    expect(back('Notes - Old name (event) <https://aird.example/r/event/budget-sync-ab12>', () => null)).toBe('Notes - !!budget-sync-ab12');
    expect(back('Old name (event) <https://aird.example/r/event/budget-sync-ab12>', () => null)).toBe('!!budget-sync-ab12');
  });

  it('find a person by the last @ on the line', () => {
    expect(back('Call @Ravi K. <https://aird.example/r/person/ravi> soon', () => 'Ravi Kumar')).toBe('Call @ravi soon');
    expect(back('mail me@home first, then @Ravi K. <https://aird.example/r/person/ravi>', () => null)).toBe('mail me@home first, then @ravi');
  });

  it('take a token written as itself, or only the link when nothing reads as its label', () => {
    expect(back('See !!budget-sync-ab12 <https://aird.example/r/event/budget-sync-ab12>', () => null)).toBe('See !!budget-sync-ab12');
    expect(back('Look here <https://aird.example/r/event/budget-sync-ab12>', () => null)).toBe('Look here !!budget-sync-ab12');
    expect(back('x<https://aird.example/r/event/budget-sync-ab12>', () => null)).toBe('x !!budget-sync-ab12');
  });

  it('leave ordinary links, other sites, meeting links and deleted references as they are', () => {
    const text = 'Docs <https://example.com/r/event/x> and <https://aird.example/meet/standup-x> and https://aird.example/r/list/groceries';
    expect(back(text)).toBe(text);
    // A deleted reference is written as text only: it stays text.
    const gone = link('Was >>invoice-9f9f');
    expect(gone).toBe('Was >> Invoice');
    expect(back(gone)).toBe(gone);
    expect(hasRefLinks(text, ORIGINS)).toBe(false);
  });

  it('keep a reference nobody could resolve as its token', () => {
    const stored = linkRefsInText('See !!unknown-1234', new Map(), ORIGIN);
    expect(stored).toBe('See !!unknown-1234 <https://aird.example/r/event/unknown-1234>');
    expect(back(stored, () => null)).toBe('See !!unknown-1234');
  });
});

const STANDUP: CalendarEvent = {
  id: 'e2',
  uid: 'e2@test',
  calendarIds: { cal1: true },
  title: 'Standup',
  start: '2026-12-14T09:00:00',
  timeZone: 'Europe/London',
  duration: 'PT15M',
  recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 4 },
  recurrenceOverrides: { '2026-12-28T09:00:00': { start: '2027-01-02T11:00:00' } },
  locations: { l1: { '@type': 'Location', name: 'Room 4' } },
  participants: {
    ben: { '@type': 'Participant', name: 'Ben', calendarAddress: 'mailto:ben@example.com', roles: { attendee: true }, participationStatus: 'accepted' },
  },
};

describe('event targets and copies', () => {
  it('name a whole event or one time of it', () => {
    expect(eventTarget('e2')).toEqual({ eventId: 'e2', recurrenceId: null });
    expect(eventTarget('e2/2026-12-21T09:00:00')).toEqual({ eventId: 'e2', recurrenceId: '2026-12-21T09:00:00' });
    expect(eventTarget('e2/garbage').recurrenceId).toBeNull();
    expect(targetId({ eventId: 'e2', recurrenceId: '2026-12-21T09:00:00' })).toBe('e2/2026-12-21T09:00:00');
  });

  it('find one time of a repeat, also when it was moved far away', () => {
    expect(instanceAt(STANDUP, '2026-12-21T09:00:00', 'UTC')?.start).toBe(Date.UTC(2026, 11, 21, 9));
    expect(instanceAt(STANDUP, '2026-12-28T09:00:00', 'UTC')?.start).toBe(Date.UTC(2027, 0, 2, 11));
    expect(instanceAt(STANDUP, '2026-12-22T09:00:00', 'UTC')).toBeNull();
  });

  it('copy what people need: when (instants), where, who, and the notes', () => {
    const one = instanceAt(STANDUP, '2026-12-21T09:00:00', 'UTC')!;
    expect(eventSnapshot(one.event, one, 'UTC')).toEqual({
      title: 'Standup',
      start: '2026-12-21T09:00:00.000Z',
      end: '2026-12-21T09:15:00.000Z',
      timeZone: 'Europe/London',
      location: 'Room 4',
      description: '',
      attendees: [{ name: 'Ben', email: 'ben@example.com', status: 'accepted' }],
    });
    const allDay = eventSnapshot({ id: 'e4', title: 'Offsite', start: '2026-12-18T00:00:00', showWithoutTime: true, duration: 'P2D' }, null, 'Asia/Kolkata');
    expect(allDay).toMatchObject({ start: '2026-12-18', end: '2026-12-20', timeZone: '' });
    expect(snapshotSpan(allDay)).toEqual({ start: Date.UTC(2026, 11, 18), end: Date.UTC(2026, 11, 20), allDay: true });
    expect(snapshotSpan({ start: 'nonsense', end: '' })).toBeNull();
  });
});
