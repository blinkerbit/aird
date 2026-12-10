// The Meet hub against a fake server: the list, an open meeting, its actions,
// the new/edit dialog, joining, and live updates.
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

const engine = vi.hoisted(() => ({ http: null as EngineModule.Http | null }));
vi.mock('@engine', async (importOriginal) => ({ ...(await importOriginal<typeof EngineModule>()), getEngine: () => engine }));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<typeof Shell>()), navigate: vi.fn() }));
vi.mock('@lib/legacy/chat/calls', () => ({ joinMeeting: vi.fn(), callsLoaded: vi.fn(), callState: vi.fn() }));

const HOUR = 3_600_000;
type Raw = Record<string, unknown>;

const LIVE: Raw = {
  id: 'm1',
  slug: 'team-sync-dec10-a1b2',
  organizer: 'ana',
  title: 'Team sync',
  visibility: 'private',
  livekit_room: 'aird-meet-m1',
  created_at: new Date(Date.now() - HOUR).toISOString(),
  expires_at: new Date(Date.now() + 5 * HOUR).toISOString(),
  ended_at: null,
  live: true,
  join_path: '/meet/team-sync-dec10-a1b2',
};
const ENDED: Raw = {
  id: 'm2',
  slug: 'retro-dec9-ffff',
  organizer: 'ben',
  title: 'Retro',
  visibility: 'public',
  livekit_room: 'aird-meet-m2',
  created_at: new Date(Date.now() - 30 * HOUR).toISOString(),
  expires_at: new Date(Date.now() + 18 * HOUR).toISOString(),
  ended_at: new Date(Date.now() - 2 * HOUR).toISOString(),
  live: false,
  join_path: '/meet/retro-dec9-ffff',
};
const USERS = [
  { username: 'ben', display_name: 'Ben Brooks' },
  { username: 'cleo', display_name: 'Cleo Chen' },
  { username: 'ana', display_name: 'Ana Alvarez' },
];

let server: FakeServer;

/** Aird's Meet API as ana sees it: she organises m1 (live), ben organised m2 (ended). */
function serve(meets: readonly Raw[] = [LIVE, ENDED]): void {
  server.route('GET', '/api/meet', () => ({ meets }));
  server.route('GET', '/api/meet/m1', () => ({ ...LIVE, participants: ['ana', 'ben'], tag_ids: [4], conversation_id: 'c1' }));
  server.route('GET', '/api/meet/m2', () => ({ ...ENDED, participants: [], conversation_id: '' }));
  server.route('GET', '/api/user-tags', () => ({ tags: [{ id: 4, name: 'Clients' }, { id: 5, name: 'Family' }], granted_files: [] }));
  server.route('GET', '/api/users/search', ({ query }) => {
    const q = (query.get('q') ?? '').toLowerCase();
    return { users: USERS.filter((user) => user.username.includes(q) || user.display_name.toLowerCase().includes(q)) };
  });
  server.route('POST', '/api/meet', () => ({ ...LIVE, id: 'm3', slug: 'design-review-x', title: 'Design review', tag_ids: [4], conversation_id: 'c3' }));
  server.route('PATCH', '/api/meet/m1', () => ({ ...LIVE, title: 'Team sync (moved)', participants: ['ana', 'ben'], tag_ids: [4] }));
  server.route('DELETE', '/api/meet/m1', () => ({ ok: true }));
  server.route('DELETE', '/api/meet/m1/remove', () => ({ ok: true }));
}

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
    expect(within(team).getByText('Live')).toBeTruthy();
    expect(within(team).getByText('//team-sync-dec10-a1b2')).toBeTruthy();
    expect(within(team).getByRole('img', { name: 'Invite only' })).toBeTruthy();
    const retro = screen.getByRole('link', { name: /Retro/ });
    expect(within(retro).getByText('Ended')).toBeTruthy();
    expect(within(retro).getByText('//retro-dec9-ffff · by ben')).toBeTruthy();
    expect(screen.getByText('Pick a meeting')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Meet' })).toBeTruthy();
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
    for (const name of ['Join', 'Copy link', 'Meeting chat', 'Edit', 'End meeting', 'Delete']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull();
    expect(screen.getByRole('link', { name: /Team sync/ }).getAttribute('aria-current')).toBe('page');
  });

  it('shows someone else’s ended meeting without Join or the organiser’s actions', async () => {
    serve();
    show({ id: 'm2' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Retro' })).toBeTruthy();
    expect(screen.getByText(/Organised by ben/)).toBeTruthy();
    expect(screen.getByText('Anyone signed in to Aird can open the link and join.')).toBeTruthy();
    for (const name of ['Join', 'Edit', 'End meeting', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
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

  it('ends a live meeting after asking', async () => {
    serve();
    show({ id: 'm1' });
    fireEvent.click(await screen.findByRole('button', { name: 'End meeting' }));
    const ask = await dialogNamed('End “Team sync”?');
    const loads = server.count('GET', '/api/meet/m1');
    fireEvent.click(within(ask).getByRole('button', { name: 'End meeting' }));
    await waitFor(() => expect(server.writes()).toContainEqual({ method: 'DELETE', path: '/api/meet/m1', body: undefined }));
    await waitFor(() => expect(lastToast()?.message).toBe('“Team sync” ended'));
    await waitFor(() => expect(server.count('GET', '/api/meet/m1')).toBeGreaterThan(loads));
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
    expect(lastToast()?.message).toBe('“Team sync” deleted');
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
    expect(within(dialog).getByText('The join link stays live for 48 hours.')).toBeTruthy();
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
