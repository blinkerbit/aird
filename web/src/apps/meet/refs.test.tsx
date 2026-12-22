// Meetings as '//' references (refs.ts, ui/MeetRefPeek.tsx): the
// suggestions (running and coming up first, by title or short name), the
// token name (the slug), the peek (when, who, Join, Live now) and the large
// view (the meeting's own detail), and live updates refreshing the answers.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import type * as EngineModule from '@engine';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { joinMeeting } from '@lib/legacy/chat/calls';
import * as resolve from '@lib/refs/resolve';
import type * as Shell from '@shell';
import { toMeeting } from './data/api';
import kinds, { forgetMeetings, meetHref, meetOption, searchMeetings } from './refs';
import { FakeServer } from './test-server';
import { MeetRefPeek, MeetRefView } from './ui/MeetRefPeek';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof Shell>()), navigate: vi.fn() }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(() => false), callState: vi.fn() }));

const HOUR = 3_600_000;
type Raw = Record<string, unknown>;

const LIVE: Raw = {
  id: 'm1', slug: 'team-sync', organizer: 'ana', title: 'Team sync', visibility: 'private', kind: 'now', state: 'in_call', in_call: true, people_in_call: 2,
  created_at: new Date(Date.now() - HOUR).toISOString(), expires_at: new Date(Date.now() + 5 * HOUR).toISOString(), live: true, join_path: '/meet/team-sync',
};
const SOON: Raw = {
  id: 'm4', slug: 'design-review', organizer: 'ben', title: 'Design review', visibility: 'private', kind: 'scheduled', state: 'upcoming',
  created_at: new Date(Date.now() - HOUR).toISOString(), starts_at: new Date(Date.now() + 2 * HOUR).toISOString(), ends_at: new Date(Date.now() + 2.5 * HOUR).toISOString(),
  expires_at: new Date(Date.now() + 9 * HOUR).toISOString(), live: true, join_path: '/meet/design-review',
};
const LATER: Raw = { ...SOON, id: 'm6', slug: 'board', title: 'Board', starts_at: new Date(Date.now() + 48 * HOUR).toISOString(), ends_at: new Date(Date.now() + 49 * HOUR).toISOString() };
const READY: Raw = {
  id: 'm5', slug: 'quick-chat', organizer: 'cleo', title: 'Quick chat', visibility: 'public', kind: 'now', state: 'ready',
  created_at: new Date(Date.now() - 2 * HOUR).toISOString(), expires_at: new Date(Date.now() + 20 * HOUR).toISOString(), live: true, join_path: '/meet/quick-chat',
};
const PAST: Raw = {
  id: 'm2', slug: 'retro', organizer: 'ben', title: 'Retro', visibility: 'public', kind: 'now', state: 'past',
  created_at: new Date(Date.now() - 30 * HOUR).toISOString(), expires_at: new Date(Date.now() - 2 * HOUR).toISOString(), live: false, join_path: '/meet/retro',
};

const meetKind = kinds[0]!;
const page = globalThis as { __AIRD_CHAT_USER__?: unknown; AirdChatWS?: unknown };
let server: FakeServer;
let refs: FakeRefs | null = null;

const item = (id: string, slug: string, title: string, live = false): ResolvedRef => ({
  kind: 'meet', name: slug, state: 'ok', canOpen: true, title, owner: 'ana', entity: { kind: 'meet.room', id, url: `/meet/${slug}` }, live: { live, state: live ? 'in_call' : 'upcoming' },
});

beforeEach(() => {
  page.__AIRD_CHAT_USER__ = 'ana';
  server = new FakeServer();
  engine.http = server.http;
  server.route('GET', '/api/meet', () => ({ meets: [LATER, READY, PAST, SOON, LIVE] }));
  server.route('GET', '/api/meet/m1', () => ({ ...LIVE, participants: ['ana', 'ben'], conversation_id: 'c1' }));
  server.route('GET', '/api/meet/m4', () => ({ ...SOON, participants: ['ana', 'cleo'], conversation_id: '' }));
  server.route('GET', '/api/meet/m5', () => ({ ...READY, participants: [], conversation_id: '' }));
  server.route('GET', '/api/meet/m2', () => ({ ...PAST, participants: [], conversation_id: '' }));
  server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk', token: 't', room: 'r', conversation_id: 'c1' }));
  vi.mocked(joinMeeting).mockResolvedValue(undefined);
  forgetMeetings();
  refs = setupFakeRefs({ kinds: [meetKind] });
});

afterEach(() => {
  refs?.cleanup();
  refs = null;
  forgetMeetings();
  delete page.__AIRD_CHAT_USER__;
  delete page.AirdChatWS;
  vi.restoreAllMocks();
});

describe('meeting suggestions', () => {
  it('puts a running call first, then coming up soonest first, then ready; past ones only when asked for', async () => {
    const all = await meetKind.search('', { limit: 10, signal: new AbortController().signal });
    expect(all.map((option) => option.id)).toEqual(['m1', 'm4', 'm6', 'm5']);
    expect(all[0]).toMatchObject({ kind: 'meet', id: 'm1', title: 'Team sync', name: 'team-sync', icon: 'phone' });
    expect(all[0]?.subtitle).toMatch(/^\/\/team-sync · In a call now/);
    expect(all[1]?.subtitle?.startsWith('//design-review · ')).toBe(true);
    const retro = await meetKind.search('retro', { limit: 10, signal: new AbortController().signal });
    expect(retro.map((option) => option.id)).toEqual(['m2']);
  });

  it('matches the title or the short name, and names the token with the slug', async () => {
    const meetings = [LIVE, SOON].map(toMeeting);
    expect(searchMeetings(meetings, 'DESIGN', 5).map((option) => option.id)).toEqual(['m4']);
    expect(searchMeetings(meetings, 'team-s', 5).map((option) => option.id)).toEqual(['m1']);
    expect(await meetKind.name(meetOption(toMeeting(SOON)))).toBe('design-review');
    expect(meetHref(item('m4', 'design-review', 'Design review'))).toBe('/meet?id=m4');
  });

  it('reads the list once for a burst of typing, and again after a meeting changes', async () => {
    const listeners: ((message: unknown) => void)[] = [];
    page.AirdChatWS = {
      connect: () => undefined,
      subscribe: (listener: (message: unknown) => void) => {
        listeners.push(listener);
        return () => undefined;
      },
    };
    const invalidate = vi.spyOn(resolve, 'invalidateRefs');
    const signal = new AbortController().signal;
    await meetKind.search('t', { limit: 5, signal });
    await meetKind.search('te', { limit: 5, signal });
    expect(server.count('GET', '/api/meet')).toBe(1);
    listeners.forEach((listener) => listener({ type: 'collab_update', kind: 'meet', id: 'm1' }));
    expect(invalidate).toHaveBeenCalledWith('meet');
    await meetKind.search('tea', { limit: 5, signal });
    expect(server.count('GET', '/api/meet')).toBe(2);
  });
});

describe('a meeting’s peek', () => {
  it('shows Live now while a call runs, who’s invited, and Join joins the call', async () => {
    render(<MeetRefPeek item={item('m1', 'team-sync', 'Team sync', true)} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Live now')).toBeTruthy();
    expect(document.querySelector('.kit-ref-live-dot')).toBeTruthy();
    expect(screen.getByText('In a call now · 2 people')).toBeTruthy();
    const people = screen.getByRole('list');
    expect(within(people).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['anaOrganiser', 'ben']);
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(joinMeeting).toHaveBeenCalled());
    expect(vi.mocked(joinMeeting).mock.calls[0]?.[1]).toBe('Team sync');
  });

  it('shows when a scheduled meeting is, without Live now', async () => {
    render(<MeetRefPeek item={item('m4', 'design-review', 'Design review')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Upcoming')).toBeTruthy();
    expect(screen.queryByText('Live now')).toBeNull();
    expect(screen.getByText(/–/)).toBeTruthy();
    expect(screen.getByText('cleo')).toBeTruthy();
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
  });

  it('says anyone can join a public one, and has no Join once it’s over', async () => {
    const { unmount } = render(<MeetRefPeek item={item('m5', 'quick-chat', 'Quick chat')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Anyone signed in to Aird can open the link and join.')).toBeTruthy();
    unmount();
    render(<MeetRefPeek item={item('m2', 'retro', 'Retro')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText('Past')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
  });

  it('says so when the meeting is gone', async () => {
    render(<MeetRefPeek item={item('m9', 'gone', 'Gone')} onOpenLarge={() => undefined} compact />);
    expect(await screen.findByText("It may have been deleted, or you aren't invited.")).toBeTruthy();
  });

  it('opens large as the meeting’s own detail', async () => {
    render(<MeetRefView item={item('m4', 'design-review', 'Design review')} onClose={() => undefined} />);
    expect(await screen.findByRole('heading', { name: 'Design review' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
  });
});
