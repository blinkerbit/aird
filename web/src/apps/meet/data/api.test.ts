// What Meet sends for the meetings rules (docs/meetings-api.md): scheduling,
// a room for a calendar event, syncing it, ending a call, deleting with or
// without telling the guests, hiding and clearing past meetings.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { FakeServer, refusal } from '../test-server';
import { clearPast, createForCalendar, deleteMeeting, endCall, hideMeeting, isCalendarFailed, scheduleMeeting, syncMeeting } from './api';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));

let server: FakeServer;

beforeEach(() => {
  server = new FakeServer();
  engine.http = server.http;
});

const START = Date.parse('2026-12-22T09:30:00Z');
const END = Date.parse('2026-12-22T10:00:00Z');

describe('making meetings', () => {
  it('schedules one: the meeting and its schedule in one request', async () => {
    server.route('POST', '/api/meet', () => ({ id: 'm1', slug: 'design-review-x7', kind: 'scheduled', state: 'upcoming', starts_at: '2026-12-22T09:30:00Z', calendar_event: true }));
    const meeting = await scheduleMeeting(
      { title: 'Design review', visibility: 'private', participants: ['usera'] },
      { start: START, end: END, timeZone: 'Asia/Kolkata', guests: ['usera', 'someone@example.com'], notify: true },
    );
    expect(server.writes()).toEqual([
      {
        method: 'POST',
        path: '/api/meet',
        body: {
          title: 'Design review',
          visibility: 'private',
          participants: ['usera'],
          schedule: { starts_at: '2026-12-22T09:30:00.000Z', ends_at: '2026-12-22T10:00:00.000Z', time_zone: 'Asia/Kolkata', guests: ['usera', 'someone@example.com'], notify: true },
        },
      },
    ]);
    expect(meeting).toMatchObject({ id: 'm1', kind: 'scheduled', state: 'upcoming', calendarEvent: true });
  });

  it('knows when the calendar event could not be made', async () => {
    server.failNext({ status: 424, error: 'calendar_failed' });
    const failure: unknown = await scheduleMeeting({ title: 'x', visibility: 'public', participants: [] }, { start: START, end: END, timeZone: 'UTC', guests: [], notify: false }).catch(
      (error: unknown) => error,
    );
    expect(isCalendarFailed(failure)).toBe(true);
    expect(isCalendarFailed(refusal(400, 'Bad times'))).toBe(false);
    expect(isCalendarFailed(new Error('calendar_failed'))).toBe(false);
  });

  it('makes a room for a calendar event, then lines it up with the event', async () => {
    server.route('POST', '/api/meet', () => ({ id: 'm2', slug: 'standup-x1', join_path: '/meet/standup-x1', kind: 'scheduled' }));
    server.route('POST', '/api/meet/sync', ({ body }) => ((body as { uid?: string }).uid ? { ok: true, meeting: { id: 'm2', slug: 'standup-x1' } } : { ok: true, meeting: null }));
    expect((await createForCalendar('Standup', START, END)).joinPath).toBe('/meet/standup-x1');
    expect(await syncMeeting('standup-x1', 'e1@test')).toMatchObject({ id: 'm2' });
    expect(await syncMeeting('standup-x1')).toBeNull();
    expect(server.writes()).toEqual([
      { method: 'POST', path: '/api/meet', body: { title: 'Standup', visibility: 'public', starts_at: '2026-12-22T09:30:00.000Z', ends_at: '2026-12-22T10:00:00.000Z', for_calendar: true } },
      { method: 'POST', path: '/api/meet/sync', body: { slug: 'standup-x1', uid: 'e1@test' } },
      { method: 'POST', path: '/api/meet/sync', body: { slug: 'standup-x1' } },
    ]);
  });
});

describe('ending, deleting and tidying', () => {
  it('ends the call for everyone with DELETE on the meeting', async () => {
    server.route('DELETE', '/api/meet/m1', () => ({ ok: true }));
    await endCall('m1');
    expect(server.writes()).toEqual([{ method: 'DELETE', path: '/api/meet/m1', body: undefined }]);
  });

  it('deletes, saying whether to tell the guests, and reads what happened to the event', async () => {
    const outcomes = ['deleted', 'failed', 'surprise'];
    server.route('DELETE', '/api/meet/m1/remove', () => ({ ok: true, calendar: outcomes.shift() }));
    expect(await deleteMeeting('m1', true)).toBe('deleted');
    expect(await deleteMeeting('m1', false)).toBe('failed');
    expect(await deleteMeeting('m1')).toBe('none');
    expect(server.requests.map((request) => request.query.get('notify'))).toEqual(['1', '0', '0']);
  });

  it('hides a meeting and clears past ones', async () => {
    server.route('POST', '/api/meet/m1/hide', () => ({ ok: true }));
    server.route('POST', '/api/meet/clear-past', () => ({ ok: true, deleted: 2, hidden: 1 }));
    await hideMeeting('m1');
    expect(await clearPast()).toEqual({ deleted: 2, hidden: 1 });
    server.route('POST', '/api/meet/clear-past', () => ({ ok: true }));
    expect(await clearPast()).toEqual({ deleted: 0, hidden: 0 });
    expect(server.writes().map(({ method, path }) => `${method} ${path}`)).toEqual(['POST /api/meet/m1/hide', 'POST /api/meet/clear-past', 'POST /api/meet/clear-past']);
  });
});
