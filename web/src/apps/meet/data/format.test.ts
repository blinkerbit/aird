// Links, live state, time left and short names: the rules the old Meet page
// and the server use.
import { describe, expect, it } from 'vitest';
import type { Meeting } from './api';
import { toDetail, toMeeting } from './api';
import { cleanSlug, meetingHref, meetingLink, meetingStatus, parseInstant, siteOrigin, suggestSlug, timeLeft, whenLine } from './format';

const NOW = Date.parse('2026-12-10T10:00:00Z');

function meeting(over: Partial<Meeting> = {}): Meeting {
  return {
    id: 'm1',
    slug: 'team-sync-dec10-a1b2',
    organizer: 'ana',
    title: 'Team sync',
    visibility: 'public',
    createdAt: '2026-12-10T09:00:00+00:00',
    expiresAt: '2026-12-12T09:00:00.123456+00:00',
    endedAt: '',
    live: true,
    joinPath: '/meet/team-sync-dec10-a1b2',
    ...over,
  };
}

describe('links', () => {
  it('shares the public address from the hosting domains, the page origin elsewhere', () => {
    expect(siteOrigin({ hostname: 'ana.aiccloud.online', origin: 'https://ana.aiccloud.online' })).toBe('https://myaird.com');
    expect(siteOrigin({ hostname: 'AIRD.AICCLOUD.ONLINE', origin: 'https://x' })).toBe('https://myaird.com');
    expect(siteOrigin({ hostname: 'aird.example.com', origin: 'https://aird.example.com' })).toBe('https://aird.example.com');
  });

  it('builds the absolute join link from join_path, or from the short name', () => {
    expect(meetingLink(meeting(), 'https://aird.example.com')).toBe('https://aird.example.com/meet/team-sync-dec10-a1b2');
    expect(meetingLink(meeting({ joinPath: '', slug: 'a b' }), 'https://x.test')).toBe('https://x.test/meet/a%20b');
    expect(meetingHref('id/1')).toBe('/meet?id=id%2F1');
  });
});

describe('live state', () => {
  it('reads Python timestamps with microseconds', () => {
    expect(parseInstant('2026-12-12T09:00:00.123456+00:00')).toBe(Date.parse('2026-12-12T09:00:00.123Z'));
    expect(parseInstant('')).toBeNull();
    expect(parseInstant('not a date')).toBeNull();
  });

  it('is live until the organiser ends it or its 48 hours pass', () => {
    expect(meetingStatus(meeting(), NOW)).toBe('live');
    expect(meetingStatus(meeting({ endedAt: '2026-12-10T09:30:00+00:00', live: false }), NOW)).toBe('ended');
    expect(meetingStatus(meeting({ live: false }), NOW)).toBe('expired');
    // The server said live, but the clock has since passed the end.
    expect(meetingStatus(meeting(), Date.parse('2026-12-12T09:00:01Z'))).toBe('expired');
  });

  it('says how long is left, rounded to hours', () => {
    expect(timeLeft('2026-12-10T15:00:00+00:00', NOW)).toBe('about 5 h left');
    expect(timeLeft('2026-12-10T10:20:00+00:00', NOW)).toBe('less than an hour left');
    expect(timeLeft('2026-12-10T09:00:00+00:00', NOW)).toBe('');
  });

  it('describes when the link works', () => {
    expect(whenLine(meeting({ expiresAt: '2026-12-10T15:00:00+00:00' }), NOW)).toMatch(/^Until .+ · about 5 h left$/);
    expect(whenLine(meeting({ endedAt: '2026-12-10T09:30:00+00:00' }), NOW)).toMatch(/^Ended /);
    expect(whenLine(meeting({ live: false, expiresAt: '2026-12-09T09:00:00+00:00' }), NOW)).toMatch(/^Expired /);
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
    const detail = toDetail({ id: 'm9', participants: ['ana', 3, '', 'ben'], tag_ids: [4, '5', 'x', -1], conversation_id: 'c1' });
    expect(detail.participants).toEqual(['ana', 'ben']);
    expect(detail.tagIds).toEqual([4, 5]);
    expect(detail.conversationId).toBe('c1');
    expect(toDetail({ id: 'm9' }).tagIds).toBeNull();
  });
});
