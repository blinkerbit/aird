// Links, where a meeting is (in a call, upcoming, ready, past), time left and
// short names: the rules the server uses.
import { describe, expect, it } from 'vitest';
import type { Meeting } from './api';
import { toDetail, toMeeting } from './api';
import { cleanSlug, formatWhen, meetingHref, meetingLink, meetingStatus, parseInstant, scheduleLine, siteOrigin, suggestSlug, timeLeft, whenLine } from './format';

const NOW = Date.parse('2026-12-10T10:00:00Z');

function meeting(over: Partial<Meeting> = {}): Meeting {
  return {
    id: 'm1',
    slug: 'team-sync-dec10-a1b2',
    organizer: 'ana',
    title: 'Team sync',
    visibility: 'public',
    kind: 'now',
    state: null,
    createdAt: '2026-12-10T09:00:00+00:00',
    expiresAt: '2026-12-12T09:00:00.123456+00:00',
    noExpiry: false,
    endedAt: '',
    live: true,
    inCall: false,
    peopleInCall: 0,
    startsAt: '',
    endsAt: '',
    lastUsedAt: '',
    calendarEvent: false,
    canDelete: null,
    joinPath: '/meet/team-sync-dec10-a1b2',
    e2e: false,
    sealedTitle: '',
    locked: false,
    titlePending: false,
    ...over,
  };
}

describe('links', () => {
  it('shares the public address from the hosting domains, the page origin elsewhere', () => {
    expect(siteOrigin({ hostname: 'ana.provider.test', origin: 'https://ana.provider.test' })).toBe('https://example.net');
    expect(siteOrigin({ hostname: 'AIRD.provider.test', origin: 'https://x' })).toBe('https://example.net');
    expect(siteOrigin({ hostname: 'aird.example.com', origin: 'https://aird.example.com' })).toBe('https://aird.example.com');
  });

  it('builds the absolute join link from join_path, or from the short name', () => {
    expect(meetingLink(meeting(), 'https://aird.example.com')).toBe('https://aird.example.com/meet/team-sync-dec10-a1b2');
    expect(meetingLink(meeting({ joinPath: '', slug: 'a b' }), 'https://x.test')).toBe('https://x.test/meet/a%20b');
    expect(meetingHref('id/1')).toBe('/meet?id=id%2F1');
  });
});

describe('where a meeting is', () => {
  it('reads Python timestamps with microseconds', () => {
    expect(parseInstant('2026-12-12T09:00:00.123456+00:00')).toBe(Date.parse('2026-12-12T09:00:00.123Z'));
    expect(parseInstant('')).toBeNull();
    expect(parseInstant('not a date')).toBeNull();
  });

  it("takes the server's state", () => {
    expect(meetingStatus(meeting({ state: 'in_call', inCall: true }), NOW)).toBe('in_call');
    expect(meetingStatus(meeting({ state: 'upcoming', kind: 'scheduled', startsAt: '2026-12-22T09:30:00Z' }), NOW)).toBe('upcoming');
    expect(meetingStatus(meeting({ state: 'ready' }), NOW)).toBe('ready');
    expect(meetingStatus(meeting({ state: 'past', live: false }), NOW)).toBe('past');
  });

  it('keeps it true as time moves on: a passed end is past, a start that came is ready', () => {
    expect(meetingStatus(meeting({ state: 'ready' }), Date.parse('2026-12-12T09:00:01Z'))).toBe('past');
    const upcoming = meeting({ state: 'upcoming', kind: 'scheduled', startsAt: '2026-12-10T10:30:00Z', expiresAt: '2026-12-10T17:00:00Z' });
    expect(meetingStatus(upcoming, NOW)).toBe('upcoming');
    expect(meetingStatus(upcoming, Date.parse('2026-12-10T10:30:00Z'))).toBe('ready');
    // A series with no end works while its event exists, whatever expires_at says.
    expect(meetingStatus(meeting({ state: 'ready', noExpiry: true, expiresAt: '2026-12-09T00:00:00Z' }), NOW)).toBe('ready');
    // A running call stays one until the server says otherwise.
    expect(meetingStatus(meeting({ state: 'in_call', expiresAt: '2026-12-09T00:00:00Z' }), NOW)).toBe('in_call');
  });

  it('works it out from live, ended_at and expires_at when the server sends no state', () => {
    expect(meetingStatus(meeting(), NOW)).toBe('ready');
    expect(meetingStatus(meeting({ endedAt: '2026-12-10T09:30:00+00:00', live: false }), NOW)).toBe('past');
    expect(meetingStatus(meeting({ live: false }), NOW)).toBe('past');
    expect(meetingStatus(meeting(), Date.parse('2026-12-12T09:00:01Z'))).toBe('past');
    expect(meetingStatus(meeting({ inCall: true }), NOW)).toBe('in_call');
    expect(meetingStatus(meeting({ kind: 'scheduled', startsAt: '2026-12-11T09:00:00Z' }), NOW)).toBe('upcoming');
    // Meet now has no start to wait for.
    expect(meetingStatus(meeting({ kind: 'now', startsAt: '2026-12-11T09:00:00Z' }), NOW)).toBe('ready');
  });

  it('says how long is left, rounded to hours', () => {
    expect(timeLeft('2026-12-10T15:00:00+00:00', NOW)).toBe('about 5 h left');
    expect(timeLeft('2026-12-10T10:20:00+00:00', NOW)).toBe('less than an hour left');
    expect(timeLeft('2026-12-10T09:00:00+00:00', NOW)).toBe('');
  });

  it('describes each state in one line', () => {
    expect(whenLine(meeting({ state: 'in_call', inCall: true, peopleInCall: 3 }), NOW)).toBe('In a call now · 3 people');
    expect(whenLine(meeting({ state: 'in_call', inCall: true, peopleInCall: 1 }), NOW)).toBe('In a call now · 1 person');
    expect(whenLine(meeting({ state: 'in_call', inCall: true }), NOW)).toBe('In a call now');
    const start = Date.parse('2026-12-22T09:30:00Z');
    expect(whenLine(meeting({ state: 'upcoming', kind: 'scheduled', startsAt: '2026-12-22T09:30:00Z' }), NOW)).toBe(`Starts ${formatWhen(start)}`);
    expect(whenLine(meeting({ expiresAt: '2026-12-10T15:00:00+00:00' }), NOW)).toMatch(/^Link works until .+ · about 5 h left$/);
    expect(whenLine(meeting({ endedAt: '2026-12-10T09:30:00+00:00', live: false }), NOW)).toMatch(/^Ended /);
    expect(whenLine(meeting({ live: false, expiresAt: '2026-12-09T09:00:00+00:00' }), NOW)).toMatch(/^Expired /);
  });

  it('says a series with no end works while its calendar event exists', () => {
    expect(whenLine(meeting({ state: 'ready', kind: 'scheduled', noExpiry: true }), NOW)).toBe('The link works while its calendar event exists');
    expect(whenLine(meeting({ state: 'upcoming', kind: 'scheduled', noExpiry: true, startsAt: '2026-12-22T09:30:00Z' }), NOW)).toMatch(
      /^Starts .+ · The link works while its calendar event exists$/,
    );
  });

  it("shows a scheduled meeting's time", () => {
    const start = Date.parse('2026-12-22T09:30:00Z');
    expect(scheduleLine(meeting({ startsAt: '2026-12-22T09:30:00Z', endsAt: '2026-12-22T10:00:00Z' }))).toMatch(new RegExp(`^${formatWhen(start)} – `));
    expect(scheduleLine(meeting({ startsAt: '2026-12-22T09:30:00Z' }))).toBe(formatWhen(start));
    expect(scheduleLine(meeting())).toBe('');
  });
});

describe('short names', () => {
  it('suggests one from the title and the date, like the old dialog', () => {
    expect(suggestSlug('Team Sync!', new Date(2026, 11, 10))).toBe('team-sync-dec10');
    expect(suggestSlug('  ---  ', new Date(2026, 0, 3))).toBe('item-jan3');
    expect(suggestSlug('A'.repeat(40), new Date(2026, 5, 1))).toBe(`${'a'.repeat(28)}-jun1`);
  });

  it('cleans typed names the way the server does', () => {
    expect(cleanSlug('  Q3 Planning / Room ')).toBe('q3-planning-room');
    expect(cleanSlug('--x--')).toBe('x');
    expect(cleanSlug('é')).toBe('');
    expect(cleanSlug('a'.repeat(50))).toHaveLength(40);
  });
});

describe('server answers', () => {
  it('reads meetings defensively', () => {
    const row = toMeeting({ id: 'm9', slug: 's', visibility: 'weird', live: 1, ended_at: null });
    expect(row).toMatchObject({ id: 'm9', visibility: 'public', live: false, endedAt: '', joinPath: '/meet/s', title: '' });
    // What older servers leave out.
    expect(row).toMatchObject({ kind: 'now', state: null, inCall: false, peopleInCall: 0, noExpiry: false, startsAt: '', calendarEvent: false, canDelete: null });
    const detail = toDetail({ id: 'm9', participants: ['ana', 3, '', 'ben'], tag_ids: [4, '5', 'x', -1], conversation_id: 'c1' });
    expect(detail.participants).toEqual(['ana', 'ben']);
    expect(detail.tagIds).toEqual([4, 5]);
    expect(detail.conversationId).toBe('c1');
    expect(toDetail({ id: 'm9' }).tagIds).toBeNull();
  });

  it('reads the meeting kinds, states and call fields', () => {
    const row = toMeeting({
      id: 'm9',
      kind: 'scheduled',
      state: 'in_call',
      in_call: true,
      people_in_call: 2,
      no_expiry: true,
      starts_at: '2026-12-22T09:30:00Z',
      ends_at: '2026-12-22T10:00:00Z',
      last_used_at: '2026-12-22T09:31:00Z',
      calendar_event: true,
      can_delete: false,
    });
    expect(row).toMatchObject({
      kind: 'scheduled',
      state: 'in_call',
      inCall: true,
      peopleInCall: 2,
      noExpiry: true,
      startsAt: '2026-12-22T09:30:00Z',
      endsAt: '2026-12-22T10:00:00Z',
      lastUsedAt: '2026-12-22T09:31:00Z',
      calendarEvent: true,
      canDelete: false,
    });
    expect(toMeeting({ kind: 'party', state: 'gone', people_in_call: -3, can_delete: 'yes' })).toMatchObject({ kind: 'now', state: null, peopleInCall: 0, canDelete: null });
  });
});
