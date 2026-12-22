// The Meet hub against a fake server: the list and its sections, Clear past,
// an open meeting and its actions (end the call, delete with or without
// telling the guests, remove from my list), the new/schedule/edit dialog,
// joining, and live updates.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@contracts/actions';
import { registerActions } from '@actions';
import type * as EngineModule from '@engine';
import { DialogHost } from '@kit/dialog';
import { toasts } from '@kit/toast';
import { callsLoaded, joinMeeting } from '@lib/legacy/chat/calls';
import type * as Shell from '@shell';
import { navigate } from '@shell';
import MeetScreen from './MeetScreen';
import { FakeServer, refusal } from './test-server';
import { defaultSlot, slotSpan } from './ui/MeetDialog';

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof Shell>()), navigate: vi.fn() }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(), callState: vi.fn() }));

const HOUR = 3_600_000;
type Raw = Record<string, unknown>;

/** ana's Meet now meeting, with a call running in it. */
const LIVE: Raw = {
  id: 'm1',
  slug: 'team-sync-dec10-a1b2',
  organizer: 'ana',
  title: 'Team sync',
  visibility: 'private',
  kind: 'now',
  state: 'in_call',
  in_call: true,
  people_in_call: 2,
  livekit_room: 'aird-meet-m1',
  created_at: new Date(Date.now() - HOUR).toISOString(),
  expires_at: new Date(Date.now() + 5 * HOUR).toISOString(),
  ended_at: null,
  live: true,
  can_delete: true,
  calendar_event: false,
  join_path: '/meet/team-sync-dec10-a1b2',
};
/** ben's meeting, its link no longer working. */
const ENDED: Raw = {
  id: 'm2',
  slug: 'retro-dec9-ffff',
  organizer: 'ben',
  title: 'Retro',
  visibility: 'public',
  kind: 'now',
  state: 'past',
  livekit_room: 'aird-meet-m2',
  created_at: new Date(Date.now() - 30 * HOUR).toISOString(),
  expires_at: new Date(Date.now() - 2 * HOUR).toISOString(),
  ended_at: null,
  live: false,
  can_delete: false,
  join_path: '/meet/retro-dec9-ffff',
};
/** ana's scheduled meeting in two days, held by a calendar event. */
const SOON: Raw = {
  id: 'm4',
  slug: 'design-review-dec12-x7',
  organizer: 'ana',
  title: 'Design review',
  visibility: 'public',
  kind: 'scheduled',
  state: 'upcoming',
  created_at: new Date(Date.now() - HOUR).toISOString(),
  starts_at: new Date(Date.now() + 48 * HOUR).toISOString(),
  ends_at: new Date(Date.now() + 48.5 * HOUR).toISOString(),
  expires_at: new Date(Date.now() + 54.5 * HOUR).toISOString(),
  ended_at: null,
  live: true,
  can_delete: true,
  calendar_event: true,
  join_path: '/meet/design-review-dec12-x7',
};
/** cleo's Meet now link, still working, no call in it. */
const READY: Raw = {
  id: 'm5',
  slug: 'quick-chat-dec10-0f',
  organizer: 'cleo',
  title: 'Quick chat',
  visibility: 'public',
  kind: 'now',
  state: 'ready',
  created_at: new Date(Date.now() - 2 * HOUR).toISOString(),
  expires_at: new Date(Date.now() + 20 * HOUR).toISOString(),
  ended_at: null,
  live: true,
  can_delete: false,
  join_path: '/meet/quick-chat-dec10-0f',
};
const USERS = [
  { username: 'ben', display_name: 'Ben Brooks' },
  { username: 'cleo', display_name: 'Cleo Chen' },
  { username: 'ana', display_name: 'Ana Alvarez' },
];

let server: FakeServer;

/** Aird's Meet API as ana sees it: she organises m1 (a call in it) and m4 (scheduled), ben organised m2 (past), cleo m5 (ready). */
function serve(meets: readonly Raw[] = [LIVE, ENDED]): void {
  server.route('GET', '/api/meet', () => ({ meets }));
  server.route('GET', '/api/meet/m1', () => ({ ...LIVE, participants: ['ana', 'ben'], tag_ids: [4], conversation_id: 'c1' }));
  server.route('GET', '/api/meet/m2', () => ({ ...ENDED, participants: [], conversation_id: '' }));
  server.route('GET', '/api/meet/m4', () => ({ ...SOON, participants: [], tag_ids: [], conversation_id: 'c4' }));
  server.route('GET', '/api/meet/m5', () => ({ ...READY, participants: [], conversation_id: '' }));
  server.route('GET', '/api/user-tags', () => ({ tags: [{ id: 4, name: 'Clients' }, { id: 5, name: 'Family' }], granted_files: [] }));
  server.route('GET', '/api/users/search', ({ query }) => {
    const q = (query.get('q') ?? '').toLowerCase();
    return { users: USERS.filter((user) => user.username.includes(q) || user.display_name.toLowerCase().includes(q)) };
  });
  server.route('POST', '/api/meet', () => ({ ...LIVE, id: 'm3', slug: 'design-review-x', title: 'Design review', tag_ids: [4], conversation_id: 'c3' }));
  server.route('PATCH', '/api/meet/m1', () => ({ ...LIVE, title: 'Team sync (moved)', participants: ['ana', 'ben'], tag_ids: [4] }));
  server.route('DELETE', '/api/meet/m1', () => ({ ok: true }));
  server.route('DELETE', '/api/meet/m1/remove', () => ({ ok: true, calendar: 'none' }));
  server.route('DELETE', '/api/meet/m4/remove', () => ({ ok: true, calendar: 'deleted' }));
  server.route('POST', '/api/meet/m2/hide', () => ({ ok: true }));
  server.route('POST', '/api/meet/clear-past', () => ({ ok: true, deleted: 1, hidden: 1 }));
}

/** The query of the last request to `method path`. */
const lastQuery = (method: string, path: string) => server.requests.filter((request) => request.method === method && request.path === path).at(-1)?.query;

const page = globalThis as { __AIRD_CHAT_USER__?: unknown; AirdChatWS?: unknown };

function show(query: Record<string, string> = {}) {
  return render(
    <>
      <MeetScreen params={{}} query={query} />
      <DialogHost />
    </>,
  );
}

/** The open modal dialog whose title is `name`. */
async function dialogNamed(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', { name });
  const dialog = heading.closest('dialog');
  if (!dialog) throw new Error(`no dialog around ${name}`);
  return dialog;
}

beforeEach(() => {
  page.__AIRD_CHAT_USER__ = 'ana';
  server = new FakeServer();
  engine.http = server.http;
  vi.mocked(joinMeeting).mockResolvedValue(undefined);
  vi.mocked(callsLoaded).mockReturnValue(false);
});

afterEach(() => {
  toasts.value = [];
  delete page.__AIRD_CHAT_USER__;
  delete page.AirdChatWS;
});

const lastToast = () => toasts.value.at(-1);

describe('the list', () => {
  it('shows each meeting as a link with its status, and asks to pick one', async () => {
    serve();
    show();
    const team = await screen.findByRole('link', { name: /Team sync/ });
    expect(team.getAttribute('href')).toBe('/meet?id=m1');
    expect(within(team).getByText('In a call')).toBeTruthy();
    expect(within(team).getByText('2 people in the call · //team-sync-dec10-a1b2')).toBeTruthy();
    expect(within(team).getByRole('img', { name: 'Invite only' })).toBeTruthy();
    const retro = screen.getByRole('link', { name: /Retro/ });
    expect(within(retro).getByText('Past')).toBeTruthy();
    expect(within(retro).getByText('//retro-dec9-ffff · by ben')).toBeTruthy();
    expect(screen.getByText('Pick a meeting')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Meet' })).toBeTruthy();
  });

  it('puts meetings in sections, upcoming soonest first, and leaves out empty ones', async () => {
    const later = { ...SOON, id: 'm6', title: 'Board', starts_at: new Date(Date.now() + 72 * HOUR).toISOString() };
    serve([later, READY, LIVE, SOON, ENDED]);
    show();
    await screen.findByRole('link', { name: /Team sync/ });
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings).toEqual(['In a call now', 'Upcoming', 'Ready', 'Past']);
    const section = (name: string) => screen.getByRole('region', { name });
    const titles = (name: string) => within(section(name)).getAllByRole('link').map((link) => link.querySelector('.meet-row-title')?.textContent);
    expect(titles('In a call now')).toEqual(['Team sync']);
    expect(titles('Upcoming')).toEqual(['Design review', 'Board']);
    expect(titles('Ready')).toEqual(['Quick chat']);
    expect(titles('Past')).toEqual(['Retro']);
    const soon = within(section('Upcoming')).getByRole('link', { name: /Design review/ });
    expect(within(soon).getByText(/^Starts .+ · \/\/design-review-dec12-x7$/)).toBeTruthy();
    expect(within(soon).getByText('Upcoming')).toBeTruthy();
    expect(within(within(section('Ready')).getByRole('link')).getByText('Ready')).toBeTruthy();
    // Only Past can be cleared.
    expect(within(section('Past')).getByRole('button', { name: 'Clear past meetings' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Clear past meetings' })).toHaveLength(1);
  });

  it('leaves out sections with nothing in them', async () => {
    serve([READY]);
    show();
    await screen.findByRole('link', { name: /Quick chat/ });
    expect(screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)).toEqual(['Ready']);
    expect(screen.queryByRole('button', { name: 'Clear past meetings' })).toBeNull();
  });

  it('clears past meetings after asking, says what went, and reloads', async () => {
    serve();
    show({ id: 'm2' });
    fireEvent.click(await screen.findByRole('button', { name: 'Clear past meetings' }));
    let ask = await dialogNamed('Clear past meetings?');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Clear past meetings?' })).toBeNull());
    expect(server.writes()).toEqual([]);

    const loads = server.count('GET', '/api/meet');
    fireEvent.click(screen.getByRole('button', { name: 'Clear past meetings' }));
    ask = await dialogNamed('Clear past meetings?');
    expect(within(ask).getByText(/Past meetings you organised are deleted/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(lastToast()?.message).toBe('Deleted 1 meeting and removed 1 meeting from your list.'));
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/clear-past', body: {} }]);
    await waitFor(() => expect(server.count('GET', '/api/meet')).toBeGreaterThan(loads));
    // The open meeting was one of them.
    expect(navigate).toHaveBeenCalledWith('/meet', { replace: true });
  });

  it('removes one meeting from the list with its × button', async () => {
    serve();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove “Retro” from my list' }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/m2/hide', body: {} }]));
  });

  it('deletes several at once: select, tick, Delete, confirm', async () => {
    serve();
    show();
    await screen.findByRole('link', { name: /Team sync/ });
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Team sync' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Retro' }));
    expect(screen.getByRole('status', { name: '' }).textContent).toBe('2 selected');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const ask = await dialogNamed('Delete or remove 2 meetings?');
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(lastToast()?.message).toBe('Deleted 1 meeting and removed 1 meeting from your list.'));
    expect(server.writes().map((w) => w.path).toSorted((a, b) => a.localeCompare(b))).toEqual(['/api/meet/m1/remove', '/api/meet/m2/hide']);
  });

  it('says when clearing failed', async () => {
    serve();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Clear past meetings' }));
    const ask = await dialogNamed('Clear past meetings?');
    server.failNext({ status: 500, error: 'Database locked' });
    fireEvent.click(within(ask).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(lastToast()).toMatchObject({ message: "Couldn't clear past meetings: Database locked", tone: 'error' }));
  });

  it('offers to start one when there are none', async () => {
    serve([]);
    show();
    expect(await screen.findByText('No meetings yet')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'New meeting' })).toHaveLength(2);
  });

  it('says when the list could not load, and tries again', async () => {
    serve();
    server.failNext({ status: 500, error: 'Database locked' });
    show();
    expect(await screen.findByText("Couldn't load your meetings")).toBeTruthy();
    expect(screen.getByText('Database locked')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /Team sync/ })).toBeTruthy();
  });

  it('reloads when the server says a meeting changed', async () => {
    const listeners = new Set<(message: unknown) => void>();
    page.AirdChatWS = {
      connect: vi.fn(),
      send: vi.fn(() => true),
      subscribe: (listener: (message: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isOpen: () => true,
    };
    serve();
    show();
    await screen.findByRole('link', { name: /Team sync/ });
    const before = server.count('GET', '/api/meet');
    for (const listener of listeners) listener({ type: 'collab_update', kind: 'meet', id: 'm1' });
    await waitFor(() => expect(server.count('GET', '/api/meet')).toBe(before + 1));
    for (const listener of listeners) listener({ type: 'collab_update', kind: 'poll', id: 'p1' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.count('GET', '/api/meet')).toBe(before + 1);
  });
});

describe('an open meeting (/meet?id=…)', () => {
  it('shows its status, link and people, and the organiser’s actions', async () => {
    serve();
    show({ id: 'm1' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Team sync' })).toBeTruthy();
    expect(screen.getByText(/You organised this/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Join link').value).toBe(`${location.origin}/meet/team-sync-dec10-a1b2`);
    expect(screen.getByText('In chat, type //team-sync-dec10-a1b2 to mention this meeting.')).toBeTruthy();
    expect(await screen.findByText('ben')).toBeTruthy();
    expect(screen.getByText('Organiser')).toBeTruthy();
    expect(await screen.findByText('Clients')).toBeTruthy();
    expect(screen.getByText(/In a call now · 2 people/)).toBeTruthy();
    for (const name of ['Join', 'Copy link', 'Meeting chat', 'Edit', 'End call for everyone', 'Delete']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from my list' })).toBeNull();
    expect(screen.getByRole('link', { name: /Team sync/ }).getAttribute('aria-current')).toBe('page');
  });

  it('shows someone else’s past meeting without Join or the organiser’s actions', async () => {
    serve();
    show({ id: 'm2' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Retro' })).toBeTruthy();
    expect(screen.getByText(/Organised by ben/)).toBeTruthy();
    expect(screen.getByText(/Expired /)).toBeTruthy();
    expect(screen.getByText('Anyone signed in to Aird can open the link and join.')).toBeTruthy();
    for (const name of ['Join', 'Edit', 'End call for everyone', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from my list' })).toBeTruthy();
  });

  it('offers Join while the link works, without ending a call nobody is in', async () => {
    serve([READY, SOON]);
    show({ id: 'm5' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Quick chat' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
    expect(screen.getByText(/Link works until .+ · about 20 h left/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove from my list' })).toBeTruthy();
  });

  it('shows when a scheduled meeting is, and where its time changes', async () => {
    serve([SOON]);
    show({ id: 'm4' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Design review' })).toBeTruthy();
    expect(screen.getByText(/^Starts /)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'End call for everyone' })).toBeNull();
    expect(screen.getByText('To change its time, edit the event in Calendar.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Calendar' }).getAttribute('href')).toMatch(/^\/calendar\?date=\d{4}-\d{2}-\d{2}$/);
  });

  it('says so when the meeting is not there for this person', async () => {
    serve();
    server.route('GET', '/api/meet/gone', () => {
      throw refusal(403, 'Forbidden');
    });
    show({ id: 'gone' });
    expect(await screen.findByText('Meeting not found')).toBeTruthy();
  });

  it('opens the meeting chat', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Meeting chat' }));
    expect(navigate).toHaveBeenCalledWith('/chat?c=c1');
  });

  it('copies the link and says so', async () => {
    serve();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(lastToast()?.message).toBe('Link copied'));
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/meet/team-sync-dec10-a1b2`);
    writeText.mockImplementation(() => Promise.reject(new Error('denied')));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(lastToast()?.tone).toBe('error'));
  });

  it('adds the meeting to a chat through chat’s action, when chat offers it', async () => {
    serve();
    const run = vi.fn((_ctx: ActionContext) => Promise.resolve());
    const unregister = registerActions([
      { id: 'chat.send-to', label: 'chat.sendTo', when: (ctx) => ctx.selection.some((ref) => ref.kind === 'meet.room'), run },
    ]);
    try {
      show({ id: 'm1' });
      fireEvent.click(await screen.findByRole('button', { name: 'Add to chat' }));
      await waitFor(() => expect(run).toHaveBeenCalled());
      expect(run.mock.calls[0]?.[0].selection).toEqual([
        { kind: 'meet.room', id: 'm1', title: 'Team sync', url: `${location.origin}/meet/team-sync-dec10-a1b2` },
      ]);
    } finally {
      unregister();
    }
  });

  it('ends the call for everyone after asking, keeping the meeting', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'End call for everyone' }));
    let ask = await dialogNamed('End the call for everyone?');
    expect(within(ask).getByText(/The link keeps working/)).toBeTruthy();
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'End the call for everyone?' })).toBeNull());
    expect(server.writes()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'End call for everyone' }));
    ask = await dialogNamed('End the call for everyone?');
    const loads = server.count('GET', '/api/meet/m1');
    fireEvent.click(within(ask).getByRole('button', { name: 'End call' }));
    await waitFor(() => expect(server.writes()).toEqual([{ method: 'DELETE', path: '/api/meet/m1', body: undefined }]));
    await waitFor(() => expect(lastToast()?.message).toBe('Call ended for everyone'));
    await waitFor(() => expect(server.count('GET', '/api/meet/m1')).toBeGreaterThan(loads));
    expect(navigate).not.toHaveBeenCalledWith('/meet', { replace: true });
  });

  it('says when ending the call failed', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'End call for everyone' }));
    const ask = await dialogNamed('End the call for everyone?');
    server.failNext({ status: 403, error: 'Forbidden' });
    fireEvent.click(within(ask).getByRole('button', { name: 'End call' }));
    await waitFor(() => expect(lastToast()).toMatchObject({ message: "Couldn't end the call: You don't have access.", tone: 'error' }));
  });

  it('deletes after a warning, then goes back to the list', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    let ask = await dialogNamed('Delete “Team sync”?');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete “Team sync”?' })).toBeNull());
    expect(server.writes()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    ask = await dialogNamed('Delete “Team sync”?');
    fireEvent.click(within(ask).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet', { replace: true }));
    expect(server.writes()).toEqual([{ method: 'DELETE', path: '/api/meet/m1/remove', body: undefined }]);
    expect(lastQuery('DELETE', '/api/meet/m1/remove')?.get('notify')).toBe('0');
    expect(lastToast()?.message).toBe('“Team sync” deleted');
  });

  it('asks whether to tell the guests before deleting a meeting its calendar event holds', async () => {
    serve([SOON]);
    show({ id: 'm4' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const ask = await dialogNamed('Delete “Design review”?');
    expect(within(ask).getByText(/its calendar event are deleted/)).toBeTruthy();
    expect(within(ask).getAllByRole('button').map((button) => button.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining('Delete and tell the guests'), expect.stringContaining('Delete without telling them'), 'Cancel']) as unknown,
    );
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Delete “Design review”?' })).toBeNull());
    expect(server.writes()).toEqual([]);
  });

  it('deletes and tells the guests', async () => {
    serve([SOON]);
    show({ id: 'm4' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const ask = await dialogNamed('Delete “Design review”?');
    fireEvent.click(within(ask).getByRole('button', { name: /Delete and tell the guests/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet', { replace: true }));
    expect(server.writes()).toEqual([{ method: 'DELETE', path: '/api/meet/m4/remove', body: undefined }]);
    expect(lastQuery('DELETE', '/api/meet/m4/remove')?.get('notify')).toBe('1');
    expect(lastToast()).toMatchObject({ message: '“Design review” deleted. The guests were sent a cancellation.', tone: 'success' });
  });

  it('deletes without telling the guests', async () => {
    serve([SOON]);
    show({ id: 'm4' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const ask = await dialogNamed('Delete “Design review”?');
    fireEvent.click(within(ask).getByRole('button', { name: /Delete without telling them/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet', { replace: true }));
    expect(lastQuery('DELETE', '/api/meet/m4/remove')?.get('notify')).toBe('0');
    expect(lastToast()?.message).toBe('“Design review” and its calendar event deleted');
  });

  it('says when the calendar event could not be deleted with the meeting', async () => {
    serve([SOON]);
    server.route('DELETE', '/api/meet/m4/remove', () => ({ ok: true, calendar: 'failed' }));
    show({ id: 'm4' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    const ask = await dialogNamed('Delete “Design review”?');
    fireEvent.click(within(ask).getByRole('button', { name: /Delete and tell the guests/ }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet', { replace: true }));
    const shown = lastToast();
    expect(shown).toMatchObject({ message: "“Design review” deleted, but its calendar event couldn't be removed. Delete it in Calendar.", tone: 'warning' });
    void shown?.action?.run();
    expect(navigate).toHaveBeenCalledWith('/calendar');
  });

  it('removes someone else’s meeting from my list', async () => {
    serve();
    show({ id: 'm2' });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from my list' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet', { replace: true }));
    expect(server.writes()).toEqual([{ method: 'POST', path: '/api/meet/m2/hide', body: {} }]);
    expect(lastToast()?.message).toBe('“Retro” removed from your list. Opening its link brings it back.');
  });

  it('says when removing from my list failed, and stays', async () => {
    serve();
    show({ id: 'm2' });
    const hide = await screen.findByRole('button', { name: 'Remove from my list' });
    server.failNext('offline');
    fireEvent.click(hide);
    await waitFor(() => expect(lastToast()).toMatchObject({ message: "Couldn't remove the meeting from your list: You're offline.", tone: 'error' }));
    expect(navigate).not.toHaveBeenCalledWith('/meet', { replace: true });
  });
});

describe('joining from the hub', () => {
  it('explains that calls are not set up on this server (503)', async () => {
    serve();
    show({ id: 'm1' });
    const join = await screen.findByRole('button', { name: 'Join' });
    server.failNext({ status: 503, error: 'LiveKit not configured' });
    fireEvent.click(join);
    const notice = await screen.findByRole('alert');
    expect(within(notice).getByText("Calls aren't set up on this server")).toBeTruthy();
    expect(within(notice).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(joinMeeting).not.toHaveBeenCalled();
    fireEvent.click(within(notice).getByRole('button', { name: 'Close' }));
    expect(screen.queryByText("Calls aren't set up on this server")).toBeNull();
  });

  it('hands the session to the call engine', async () => {
    serve();
    server.route('POST', '/api/meet/m1/token', () => ({ url: 'wss://lk.test', token: 'tok', room: 'aird-meet-m1', conversation_id: 'c1' }));
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    await waitFor(() => expect(joinMeeting).toHaveBeenCalled());
    expect(vi.mocked(joinMeeting).mock.calls[0]?.slice(0, 2)).toEqual([{ url: 'wss://lk.test', token: 'tok', mode: 'video', conversation_id: 'c1' }, 'Team sync']);
  });

  it('tells people the meeting ended when the server refuses (410)', async () => {
    serve();
    show({ id: 'm1' });
    const join = await screen.findByRole('button', { name: 'Join' });
    server.failNext({ status: 410, error: 'Meeting expired or ended' });
    fireEvent.click(join);
    expect(await screen.findByText('This meeting has ended')).toBeTruthy();
  });
});

describe('the new and edit dialog', () => {
  it('needs a title', async () => {
    serve();
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'New meeting' }))[0]!);
    const dialog = await dialogNamed('New meeting');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create meeting' }));
    expect(await within(dialog).findByText('Add a title.')).toBeTruthy();
    expect(within(dialog).getByText('The link works until nobody has used it for 24 hours. Each call keeps it working.')).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLInputElement>(/^Now/).checked).toBe(true);
    expect(server.writes()).toEqual([]);
  });

  it('tags: picks one of yours or makes a new one', async () => {
    serve();
    server.route('POST', '/api/user-tags', () => ({ id: 9, name: 'Board', color: '#888888' }));
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'New meeting' }))[0]!);
    const dialog = await dialogNamed('New meeting');
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Board review' } });
    const tags = within(dialog).getByRole('combobox', { name: 'Tags' });
    tags.focus();
    fireEvent.input(tags, { target: { value: 'Cli' } });
    fireEvent.click(await screen.findByRole('option', { name: /Clients/ }));
    fireEvent.input(tags, { target: { value: 'Board' } });
    fireEvent.click(await screen.findByRole('option', { name: /Board/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create meeting' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet?id=m3'));
    expect(server.writes()).toEqual([
      { method: 'POST', path: '/api/user-tags', body: { name: 'Board', access: 'none' } },
      { method: 'POST', path: '/api/meet', body: expect.objectContaining({ title: 'Board review', tag_ids: [4, 9] }) as unknown },
    ]);
  });

  it('creates a private meeting: the short name follows the title, people come from search', async () => {
    serve();
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'New meeting' }))[0]!);
    const dialog = await dialogNamed('New meeting');
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    const slug = within(dialog).getByLabelText<HTMLInputElement>('Short name');
    expect(slug.value).toMatch(/^design-review-[a-z]{3}\d{1,2}$/);
    fireEvent.click(within(dialog).getByLabelText(/Only people you invite/));
    const people = within(dialog).getByRole('combobox', { name: 'People who can open it' });
    people.focus();
    fireEvent.input(people, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create meeting' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet?id=m3'));
    expect(server.writes()).toEqual([
      { method: 'POST', path: '/api/meet', body: { title: 'Design review', visibility: 'private', participants: ['ben'], slug: slug.value, tag_ids: [] } },
    ]);
    expect(lastToast()?.message).toContain('“Design review” is ready');
  });

  it('keeps a short name the person typed', async () => {
    serve();
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: 'New meeting' }))[0]!);
    const dialog = await dialogNamed('New meeting');
    fireEvent.input(within(dialog).getByLabelText('Short name'), { target: { value: 'Weekly Sync!' } });
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Something else' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create meeting' }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]?.body).toMatchObject({ title: 'Something else', visibility: 'public', participants: [], slug: 'weekly-sync' });
  });

  it('edits a meeting, keeping its link when the short name is unchanged', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await dialogNamed('Edit meeting');
    const title = within(dialog).getByLabelText<HTMLInputElement>(/^Title/);
    expect(title.value).toBe('Team sync');
    expect(await within(dialog).findByText('Clients')).toBeTruthy();
    expect(within(dialog).getByText('ben')).toBeTruthy();
    fireEvent.input(title, { target: { value: 'Team sync (moved)' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save meeting' }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]).toEqual({
      method: 'PATCH',
      path: '/api/meet/m1',
      body: { title: 'Team sync (moved)', visibility: 'private', participants: ['ben'], tag_ids: [4] },
    });
    await waitFor(() => expect(lastToast()?.message).toBe('Meeting saved'));
  });

  it('shows what went wrong and keeps the dialog open', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await dialogNamed('Edit meeting');
    await within(dialog).findByText('Clients');
    server.failNext({ status: 400, error: 'Could not update meeting' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save meeting' }));
    expect(await within(dialog).findByText("Couldn't save the meeting: Could not update meeting")).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Edit meeting' })).toBeTruthy();
  });
});

describe('scheduling a meeting', () => {
  const SCHEDULED: Raw = { ...SOON, id: 'm7', slug: 'design-review-x7', title: 'Design review', participants: [], conversation_id: 'c7' };

  async function scheduleDialog(): Promise<HTMLElement> {
    fireEvent.click(await screen.findByRole('button', { name: 'Schedule' }));
    return dialogNamed('New meeting');
  }

  it('opens on Schedule from the header, starting at the next half hour for 30 minutes, in the browser’s time zone', async () => {
    serve();
    show();
    const dialog = await scheduleDialog();
    expect(within(dialog).getByLabelText<HTMLInputElement>(/^Schedule/).checked).toBe(true);
    expect(within(dialog).getByRole('textbox', { name: /^Date/ })).toBeTruthy();
    const start = within(dialog).getByRole<HTMLInputElement>('combobox', { name: /^Start/ });
    const end = within(dialog).getByRole<HTMLInputElement>('combobox', { name: /^End/ });
    expect(start.value).not.toBe('');
    expect(end.value).not.toBe('');
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(within(dialog).getByText(new RegExp(`Times are in your time zone, ${zone.replace('/', '\\/')}`))).toBeTruthy();
    expect(within(dialog).getByRole('checkbox', { name: /Email the guests an invitation/ })).toHaveProperty('checked', true);
    expect(within(dialog).getByText('The link works until 6 hours after the meeting ends.')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Schedule meeting' })).toBeTruthy();
    // Now takes the schedule away again.
    fireEvent.click(within(dialog).getByLabelText(/^Now/));
    expect(within(dialog).queryByRole('combobox', { name: /^Start/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Create meeting' })).toBeTruthy();
  });

  it('schedules it with Aird guests and typed email addresses, and says the guests were invited', async () => {
    serve();
    server.route('POST', '/api/meet', () => SCHEDULED);
    show();
    const before = Date.now();
    const dialog = await scheduleDialog();
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    const guests = within(dialog).getByRole('combobox', { name: 'Guests' });
    guests.focus();
    fireEvent.input(guests, { target: { value: 'be' } });
    fireEvent.click(await screen.findByRole('option', { name: /Ben Brooks/ }));
    fireEvent.input(guests, { target: { value: 'Zed@Example.com' } });
    fireEvent.keyDown(guests, { key: 'Enter' });
    // A chip for it, once the typed address is taken.
    expect(await within(dialog).findByRole('button', { name: 'Remove zed@example.com' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule meeting' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/meet?id=m7'));

    const [write] = server.writes();
    expect(write).toMatchObject({ method: 'POST', path: '/api/meet' });
    const body = write?.body as { title: string; visibility: string; participants: string[]; schedule: Record<string, unknown> };
    expect(body).toMatchObject({ title: 'Design review', visibility: 'public', participants: [] });
    expect(body.schedule).toMatchObject({ time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone, guests: ['ben', 'zed@example.com'], notify: true });
    const startsAt = Date.parse(String(body.schedule['starts_at']));
    const endsAt = Date.parse(String(body.schedule['ends_at']));
    expect(startsAt).toBeGreaterThan(before);
    expect(startsAt - before).toBeLessThanOrEqual(30 * 60_000);
    expect(new Date(startsAt).getMinutes() % 30).toBe(0);
    expect(endsAt - startsAt).toBe(30 * 60_000);
    expect(lastToast()?.message).toMatch(/^“Design review” is scheduled for .+\. The guests were sent an invitation\.$/);
  });

  it('makes a private one open to its Aird guests, and can leave the invitation out', async () => {
    serve();
    server.route('POST', '/api/meet', () => SCHEDULED);
    show();
    const dialog = await scheduleDialog();
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    fireEvent.click(within(dialog).getByLabelText(/Only people you invite/));
    // The guests are the people invited: no second picker.
    expect(within(dialog).queryByRole('combobox', { name: 'People who can open it' })).toBeNull();
    const guests = within(dialog).getByRole('combobox', { name: 'Guests' });
    guests.focus();
    fireEvent.input(guests, { target: { value: 'cle' } });
    fireEvent.click(await screen.findByRole('option', { name: /Cleo Chen/ }));
    fireEvent.input(guests, { target: { value: 'zed@example.com' } });
    fireEvent.keyDown(guests, { key: 'Enter' });
    await within(dialog).findByRole('button', { name: 'Remove zed@example.com' });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Email the guests an invitation/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule meeting' }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    expect(server.writes()[0]?.body).toMatchObject({ visibility: 'private', participants: ['cleo'], schedule: { guests: ['cleo', 'zed@example.com'], notify: false } });
    await waitFor(() => expect(lastToast()?.message).toMatch(/^“Design review” is scheduled for .+ and is in your calendar\.$/));
  });

  it('says plainly when the calendar event could not be made, and keeps the dialog open', async () => {
    serve();
    show();
    const dialog = await scheduleDialog();
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    server.failNext({ status: 424, error: 'calendar_failed' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule meeting' }));
    expect(await within(dialog).findByText("The meeting couldn't be added to your calendar, so nothing was made. Try again in a moment.")).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'New meeting' })).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('shows the server’s reason for other refusals', async () => {
    serve();
    show();
    const dialog = await scheduleDialog();
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    server.failNext({ status: 400, error: 'The end must be after the start' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule meeting' }));
    expect(await within(dialog).findByText("Couldn't schedule the meeting: The end must be after the start")).toBeTruthy();
  });

  it('keeps the length when the start moves', async () => {
    serve();
    server.route('POST', '/api/meet', () => SCHEDULED);
    show();
    const dialog = await scheduleDialog();
    fireEvent.input(within(dialog).getByLabelText(/^Title/), { target: { value: 'Design review' } });
    const typeTime = (box: HTMLElement, value: string) => {
      fireEvent.focus(box);
      fireEvent.input(box, { target: { value } });
      fireEvent.blur(box);
    };
    typeTime(within(dialog).getByRole('combobox', { name: /^Start/ }), '10:00');
    typeTime(within(dialog).getByRole('combobox', { name: /^End/ }), '11:15');
    typeTime(within(dialog).getByRole('combobox', { name: /^Start/ }), '14:00');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Schedule meeting' }));
    await waitFor(() => expect(server.writes()).toHaveLength(1));
    const schedule = (server.writes()[0]?.body as { schedule: Record<string, string> }).schedule;
    const startsAt = new Date(Date.parse(schedule['starts_at'] ?? ''));
    expect([startsAt.getHours(), startsAt.getMinutes()]).toEqual([14, 0]);
    expect(Date.parse(schedule['ends_at'] ?? '') - startsAt.getTime()).toBe(75 * 60_000);
  });
});

describe('the schedule’s times', () => {
  it('starts at the next half hour, 30 minutes long, moving to the next day near midnight', () => {
    const at = (iso: string) => Date.parse(iso);
    expect(defaultSlot(at('2026-12-19T09:10:00Z'), 'UTC')).toEqual({ date: { year: 2026, month: 12, day: 19 }, start: { hour: 9, minute: 30 }, end: { hour: 10, minute: 0 } });
    expect(defaultSlot(at('2026-12-19T09:30:00Z'), 'UTC').start).toEqual({ hour: 10, minute: 0 });
    expect(defaultSlot(at('2026-12-19T23:40:00Z'), 'UTC')).toEqual({ date: { year: 2026, month: 12, day: 20 }, start: { hour: 0, minute: 0 }, end: { hour: 0, minute: 30 } });
    // In the browser's zone, not UTC.
    expect(defaultSlot(at('2026-12-19T09:10:00Z'), 'Asia/Kolkata').start).toEqual({ hour: 15, minute: 0 });
  });

  it('ends on the next day when the end is at or before the start', () => {
    const date = { year: 2026, month: 12, day: 19 };
    expect(slotSpan({ date, start: { hour: 23, minute: 30 }, end: { hour: 0, minute: 0 } }, 'UTC')).toEqual({
      start: Date.parse('2026-12-19T23:30:00Z'),
      end: Date.parse('2026-12-20T00:00:00Z'),
    });
    expect(slotSpan({ date, start: { hour: 9, minute: 30 }, end: { hour: 10, minute: 0 } }, 'Asia/Kolkata')).toEqual({
      start: Date.parse('2026-12-19T04:00:00Z'),
      end: Date.parse('2026-12-19T04:30:00Z'),
    });
  });
});
