// A meeting's own link (/meet/<name>) for people signed in.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as EngineModule from '@engine';
import { callsLoaded, joinMeeting } from '@lib/legacy/chat/calls';
import JoinScreen from './JoinScreen';
import { FakeServer } from './test-server';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(), callState: vi.fn() }));

const HOUR = 3_600_000;
const ROW = {
  id: 'm1',
  slug: 'standup-dec10-0a0b',
  organizer: 'ben',
  title: 'Standup',
  visibility: 'public',
  created_at: new Date(Date.now() - HOUR).toISOString(),
  expires_at: new Date(Date.now() + 3 * HOUR).toISOString(),
  ended_at: null,
  live: true,
  join_path: '/meet/standup-dec10-0a0b',
};

const BY_SLUG = '/api/meet/by-slug/standup-dec10-0a0b';
const page = globalThis as { __AIRD_CHAT_USER__?: unknown };
let server: FakeServer;

beforeEach(() => {
  page.__AIRD_CHAT_USER__ = 'ana';
  server = new FakeServer();
  engine.http = server.http;
  vi.mocked(joinMeeting).mockResolvedValue(undefined);
  vi.mocked(callsLoaded).mockReturnValue(false);
});

afterEach(() => {
  delete page.__AIRD_CHAT_USER__;
});

const open = (slug: string) => render(<JoinScreen params={{ slug }} query={{}} />);

describe('/meet/<name>', () => {
  it('shows the meeting, who organised it, and Join while its link works', async () => {
    server.route('GET', BY_SLUG, () => ROW);
    server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'r', conversation_id: 'c1' }));
    open('standup-dec10-0a0b');
    expect(await screen.findByRole('heading', { level: 1, name: 'Standup' })).toBeTruthy();
    expect(screen.getByText(/Organised by ben/)).toBeTruthy();
    // An older server sends no state: a link that works with no call in it is ready.
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Meeting details' }).getAttribute('href')).toBe('/meet?id=m1');
    expect(screen.getByRole('link', { name: 'Back to Meet' }).getAttribute('href')).toBe('/meet');
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(joinMeeting).toHaveBeenCalled());
    expect(vi.mocked(joinMeeting).mock.calls[0]?.[0]).toEqual({ url: 'wss://lk.test', token: 'tok', mode: 'video', conversation_id: 'c1' });
  });

  it('says when the link no longer works, without Join', async () => {
    server.route('GET', BY_SLUG, () => ({ ...ROW, state: 'past', live: false, expires_at: new Date(Date.now() - HOUR).toISOString() }));
    open('standup-dec10-0a0b');
    expect(await screen.findByText("This meeting's link no longer works.")).toBeTruthy();
    expect(screen.getByText('Past')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
  });

  it('offers Join before a scheduled meeting starts, and while a call is running', async () => {
    const starts = new Date(Date.now() + 2 * HOUR).toISOString();
    let row: Record<string, unknown> = { ...ROW, kind: 'scheduled', state: 'upcoming', starts_at: starts };
    server.route('GET', BY_SLUG, () => row);
    const view = open('standup-dec10-0a0b');
    expect(await screen.findByText('Upcoming')).toBeTruthy();
    expect(screen.getByText(/Starts /)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
    view.unmount();
    row = { ...ROW, state: 'in_call', in_call: true, people_in_call: 3 };
    open('standup-dec10-0a0b');
    expect(await screen.findByText('In a call')).toBeTruthy();
    expect(screen.getByText(/In a call now · 3 people/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
  });

  it('explains a refused join: calls not set up (503)', async () => {
    server.route('GET', BY_SLUG, () => ROW);
    open('standup-dec10-0a0b');
    const join = await screen.findByRole('button', { name: 'Join' });
    server.failNext({ status: 503, error: 'LiveKit not configured' });
    fireEvent.click(join);
    const notice = await screen.findByRole('alert');
    expect(within(notice).getByText("Calls aren't set up on this server")).toBeTruthy();
    expect(joinMeeting).not.toHaveBeenCalled();
  });

  it('explains a refused join: not invited (403), and checks the list again', async () => {
    server.route('GET', BY_SLUG, () => ROW);
    open('standup-dec10-0a0b');
    const join = await screen.findByRole('button', { name: 'Join' });
    server.failNext({ status: 403, error: 'Forbidden' });
    fireEvent.click(join);
    expect(await screen.findByText("You can't join this meeting")).toBeTruthy();
    await waitFor(() => expect(server.count('GET', BY_SLUG)).toBe(2));
  });

  it('says when no meeting has that name for this person (the server answers 403)', async () => {
    server.route('GET', BY_SLUG, () => ROW);
    server.failNext({ status: 403, error: 'Forbidden' });
    open('nope-0000');
    expect(await screen.findByText('Meeting not found')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Meet' })).toBeTruthy();
  });

  it('offers Try again when the meetings could not be read', async () => {
    server.failNext('offline');
    server.route('GET', BY_SLUG, () => ROW);
    open('standup-dec10-0a0b');
    expect(await screen.findByText("You're offline.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Standup' })).toBeTruthy();
  });
});
