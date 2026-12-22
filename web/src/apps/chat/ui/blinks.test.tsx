// Blinks in Chat: the header's "Add a blink", the slim "new blinks" line
// (only unseen, unmuted people, in the server's order, plus your own with
// its views; gone when there is nothing), rings on row and header avatars,
// and the Blinks actions they run. Nothing for people without Blinks.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, startTestEngine } from '@engine/testing';
import { BlinkAddButton, BlinkLine, HeaderFace, HeaderRing, RowAvatar } from './blinks';

const shell = vi.hoisted(() => ({ blinks: true }));
vi.mock('@shell', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useMe: () => ({
    user: {
      username: 'ana',
      displayName: 'Ana',
      avatarUrl: '',
      isAdmin: false,
    },
    plugins: { blinks: shell.blinks },
    flags: {},
  }),
}));
const actions = vi.hoisted(() => ({ run: vi.fn(() => Promise.resolve(true)) }));
vi.mock('@actions', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  runActionById: actions.run,
}));

interface RingIn {
  username: string;
  unseen?: number;
  muted?: boolean;
  mine?: boolean;
  views?: number;
}
const ring = ({ username, unseen = 1, muted = false, mine = false, views }: RingIn) => ({
  username,
  name: username[0]!.toUpperCase() + username.slice(1),
  avatarUrl: `/api/avatar/${username}`,
  count: 2,
  unseen,
  seenAll: unseen === 0,
  latestAt: 1000,
  muted,
  mine,
  ...(views === undefined ? {} : { views }),
});

let reply: unknown;
let calls = 0;

type Row = ReturnType<typeof ring> & { id: string };
const rowsOf = (raw: unknown): Row[] => {
  const { me, rings } = raw as {
    me: ReturnType<typeof ring> | null;
    rings: ReturnType<typeof ring>[];
  };
  return [...(me ? [me] : []), ...rings].map((row) => ({
    ...row,
    id: row.username,
  }));
};

/** The Blinks section's source, as far as Chat sees it (sections don't import each other). */
function startServer() {
  const server = new FakeJmap();
  server.route('GET', '/api/next/blinks/rings', () => {
    calls += 1;
    return reply;
  });
  startTestEngine({
    server,
    sources: [
      {
        id: 'blinks',
        async get(ctx, request) {
          const rows = rowsOf(await ctx.http.get('/api/next/blinks/rings'));
          return {
            list: rows.filter((row) => request.ids.includes(row.id)),
            notFound: request.ids.filter((id) => !rows.some((row) => row.id === id)),
            state: null,
          };
        },
        async query(ctx) {
          const rows = rowsOf(await ctx.http.get('/api/next/blinks/rings'));
          return {
            ids: rows.map((row) => row.id),
            position: 0,
            total: rows.length,
            queryState: null,
            canCalculateChanges: false,
            records: { list: rows, notFound: [], state: null },
          };
        },
      },
    ],
  });
}

const selections = (id: string) => (actions.run.mock.calls as unknown as [string, { selection: unknown[] }][]).filter(([action]) => action === id).map(([, ctx]) => ctx.selection);

beforeEach(() => {
  shell.blinks = true;
  calls = 0;
  reply = {
    me: null,
    rings: [ring({ username: 'ben' }), ring({ username: 'cleo' }), ring({ username: 'dee', unseen: 0 }), ring({ username: 'eve', muted: true })],
    state: 's1',
  };
});
afterEach(() => {
  cleanup();
  stopEngine();
});

describe('new blinks line', () => {
  it('names only the people with something new, and watches them all in order', async () => {
    startServer();
    render(<BlinkLine />);
    const line = await screen.findByRole('group', { name: 'New blinks' });
    const watch = await within(line).findByRole('button', {
      name: 'New blinks from Ben and Cleo',
    });
    // Seen (Dee) and muted (Eve) people stay off the line.
    expect(line.querySelectorAll('.kit-avatar-ring-new')).toHaveLength(2);
    expect(line.querySelectorAll('.kit-avatar-ring-seen')).toHaveLength(0);
    fireEvent.click(watch);
    await waitFor(() => expect(selections('blinks.open')).toHaveLength(1));
    expect(selections('blinks.open')[0]).toEqual([
      { kind: 'person', id: 'ben', url: '/blinks?open=1' },
      { kind: 'person', id: 'cleo', url: '/blinks?open=1' },
    ]);
  });

  it('says "and N others" past two people, by first name, with three faces and a "+N"', async () => {
    reply = {
      me: null,
      rings: [{ ...ring({ username: 'ben' }), name: 'Ben Ross' }, ...['cleo', 'dee', 'eve'].map((username) => ring({ username }))],
      state: 's4',
    };
    startServer();
    render(<BlinkLine />);
    const line = await screen.findByRole('group', { name: 'New blinks' });
    expect(
      await within(line).findByRole('button', {
        name: 'New blinks from Ben, Cleo and 2 others',
      }),
    ).toBeTruthy();
    expect(line.querySelectorAll('.kit-avatar-ring-new')).toHaveLength(3);
    expect(line.querySelector('.chat-blinks-more')?.textContent).toBe('+1');
  });

  it('counts one person’s blinks', async () => {
    reply = {
      me: null,
      rings: [ring({ username: 'ben', unseen: 3 })],
      state: 's5',
    };
    startServer();
    render(<BlinkLine />);
    expect(await screen.findByRole('button', { name: 'New blinks from Ben' })).toBeTruthy();
    cleanup();
    stopEngine();
    reply = {
      me: null,
      rings: [ring({ username: 'ben', unseen: 1 })],
      state: 's6',
    };
    startServer();
    render(<BlinkLine />);
    expect(await screen.findByRole('button', { name: 'New blink from Ben' })).toBeTruthy();
  });

  it('shows your own blinks with their views, and alone when nothing else is new', async () => {
    reply = {
      ...(reply as object),
      me: ring({ username: 'ana', mine: true, unseen: 0, views: 4 }),
    };
    startServer();
    render(<BlinkLine />);
    const yours = await screen.findByRole('button', {
      name: 'Your blinks, 4 views',
    });
    expect(yours.querySelector('.kit-avatar-ring-seen')).not.toBeNull();
    fireEvent.click(yours);
    await waitFor(() => expect(selections('blinks.open')).toEqual([[{ kind: 'person', id: 'ana', url: '/blinks?open=1' }]]));
    cleanup();
    stopEngine();
    reply = {
      me: ring({ username: 'ana', mine: true, unseen: 0, views: 1 }),
      rings: [ring({ username: 'dee', unseen: 0 })],
      state: 's7',
    };
    startServer();
    render(<BlinkLine />);
    const alone = await screen.findByRole('button', {
      name: 'Your blinks, 1 view',
    });
    expect(alone.textContent).toContain('Your blinks');
    expect(screen.queryByRole('button', { name: /^New blink/ })).toBeNull();
  });

  it('takes no room when there is nothing new and no blinks of yours, yet still rings the rows', async () => {
    reply = {
      me: null,
      rings: [ring({ username: 'dee', unseen: 0 }), ring({ username: 'eve', muted: true })],
      state: 's8',
    };
    startServer();
    render(
      <>
        <BlinkLine />
        <div data-testid="row">
          <RowAvatar username="dee" person={{ username: 'dee', name: 'Dee' }} size={40} />
        </div>
      </>,
    );
    await waitFor(() => expect(screen.getByTestId('row').querySelector('.kit-avatar-ring-seen')).not.toBeNull());
    expect(screen.queryByRole('group', { name: 'New blinks' })).toBeNull();
    expect(document.querySelector('.chat-blinks-line')).toBeNull();
  });

  it('keeps friends you have watched in a greyed row, one press from their blinks (muted ones stay out)', async () => {
    startServer();
    render(<BlinkLine />);
    const watched = await screen.findByRole('group', {
      name: 'Blinks you have watched',
    });
    // Dee is all seen; Ben and Cleo are on the new line; Eve is muted.
    expect(within(watched).getAllByRole('button')).toHaveLength(1);
    const dee = within(watched).getByRole('button', {
      name: 'Blinks from Dee',
    });
    expect(dee.querySelector('.kit-avatar-ring-seen')).not.toBeNull();
    expect(dee.textContent).toContain('Dee');
    fireEvent.click(dee);
    await waitFor(() => expect(selections('blinks.open')).toEqual([[{ kind: 'person', id: 'dee', url: '/blinks?open=1' }]]));
  });

  it('shows only the greyed row when nothing is new', async () => {
    reply = {
      me: null,
      rings: [ring({ username: 'dee', unseen: 0 })],
      state: 's20',
    };
    startServer();
    render(<BlinkLine />);
    await screen.findByRole('button', { name: 'Blinks from Dee' });
    expect(document.querySelector('.chat-blinks-line')).toBeNull();
  });

  it('folds away once everything new has been watched', async () => {
    reply = { me: null, rings: [ring({ username: 'ben' })], state: 's9' };
    startServer();
    actions.run.mockImplementationOnce(() => {
      reply = {
        me: null,
        rings: [ring({ username: 'ben', unseen: 0 })],
        state: 's10',
      };
      return Promise.resolve(true);
    });
    render(<BlinkLine />);
    fireEvent.click(await screen.findByRole('button', { name: 'New blink from Ben' }));
    await waitFor(() => expect(document.querySelector('.chat-blinks-line')).toBeNull(), { timeout: 2000 });
  });

  it('adds a blink from the header button', async () => {
    startServer();
    render(<BlinkAddButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Add a blink' }));
    await waitFor(() => expect(selections('blinks.post')).toEqual([[{ kind: 'person', id: 'ana', url: '/blinks?post=1' }]]));
  });

  it('is not there for people without Blinks', () => {
    shell.blinks = false;
    render(<BlinkLine />);
    render(<BlinkAddButton />);
    expect(document.querySelector('.chat-blinks-line')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add a blink' })).toBeNull();
    render(<RowAvatar username="ben" person={{ username: 'ben', name: 'Ben' }} size={40} />);
    render(<HeaderRing username="ben" person={{ username: 'ben', name: 'Ben' }} />);
    expect(document.querySelector('.kit-avatar-ring')).toBeNull();
    expect(calls).toBe(0);
  });
});

describe('ringed avatars', () => {
  it('rings a row’s avatar from the line’s data; a press opens that person', async () => {
    startServer();
    render(
      <>
        <BlinkLine />
        <div data-testid="row">
          <RowAvatar username="ben" person={{ username: 'ben', name: 'Ben' }} size={40} />
        </div>
        <div data-testid="plain">
          <RowAvatar username="zed" person={{ username: 'zed', name: 'Zed' }} size={40} />
        </div>
      </>,
    );
    const row = screen.getByTestId('row');
    await waitFor(() => expect(row.querySelector('.kit-avatar-ring-new')).not.toBeNull());
    // Pointer only: a row (a list option) holds no second button.
    expect(within(row).queryByRole('button')).toBeNull();
    fireEvent.click(row.querySelector('.kit-avatar-action')!);
    await waitFor(() => expect(selections('blinks.open')).toEqual([[{ kind: 'person', id: 'ben', url: '/blinks?open=1' }]]));
    expect(screen.getByTestId('plain').querySelector('.kit-avatar-ring')).toBeNull();
  });

  it('gives a direct chat’s header the ring as its own button', async () => {
    startServer();
    render(
      <header>
        <HeaderRing username="cleo" person={{ username: 'cleo', name: 'Cleo' }} />
        <button type="button" aria-label="Details">
          <HeaderFace username="cleo" person={{ username: 'cleo', name: 'Cleo' }} size={36} />
        </button>
      </header>,
    );
    const open = await screen.findByRole('button', {
      name: 'Blinks from Cleo',
    });
    expect(open.querySelector('.kit-avatar-ring-new')).not.toBeNull();
    // The details button doesn't show the avatar twice.
    expect(screen.getByRole('button', { name: 'Details' }).querySelector('.kit-avatar')).toBeNull();
    fireEvent.click(open);
    await waitFor(() => expect(selections('blinks.open')).toEqual([[{ kind: 'person', id: 'cleo', url: '/blinks?open=1' }]]));
  });
});
