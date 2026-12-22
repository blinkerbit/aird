// The /blinks page against the engine and a small Blinks server: your own
// blinks with "Seen by n", everyone's rings in order, opening a ring, and a
// live frame bringing a new ring in.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import { FakeJmap, fakeSocket, startTestEngine } from '@engine/testing';
import { DialogHost } from '@kit/dialog';
import type { Blink, Ring, RingsReply } from './source/wire';
import manifest from './manifest';
import source from './source';

vi.mock('@shell', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  navigate: vi.fn(),
  useMe: () => ({ user: { username: 'ana', displayName: 'Ana', avatarUrl: '', isAdmin: false }, plugins: { blinks: true }, flags: {} }),
}));

const NOW = Date.now();
const ring = (username: string, extra: Partial<Ring> = {}): Ring => ({
  username,
  name: username[0]!.toUpperCase() + username.slice(1),
  avatarUrl: `/api/avatar/${username}`,
  count: 1,
  unseen: 1,
  seenAll: false,
  latestAt: NOW - 60_000,
  muted: false,
  mine: false,
  ...extra,
});
const blink = (id: string, by: string, extra: Partial<Blink> = {}): Blink => ({ id, by, kind: 'text', createdAt: NOW - 7_200_000, expiresAt: NOW + 3_600_000, seen: false, text: `Text ${id}`, bg: 0, font: 0, ...extra });

class FakeBlinks {
  reply: RingsReply = {
    me: ring('ana', { mine: true, seenAll: true, unseen: 0, count: 1, views: 3 }),
    rings: [ring('ben', { latestAt: NOW - 1000 }), ring('cleo', { seenAll: true, unseen: 0 }), ring('dee', { muted: true })],
    state: 's1',
  };
  lists: Record<string, Blink[]> = { ana: [blink('A1', 'ana', { seen: true, views: 3 })], ben: [blink('B1', 'ben')], cleo: [blink('C1', 'cleo', { seen: true })] };
  ringCalls = 0;
  serve(server: FakeJmap): void {
    server.route('GET', '/api/next/blinks/rings', () => {
      this.ringCalls += 1;
      return this.reply;
    });
    server.route('GET', '/api/next/blinks/list', ({ url }) => {
      const by = url.searchParams.get('by') ?? '';
      return { person: { username: by, name: by[0]!.toUpperCase() + by.slice(1), avatarUrl: `/api/avatar/${by}`, muted: false }, blinks: this.lists[by] ?? [] };
    });
    server.route('POST', '/api/next/blinks/view', () => ({ id: 'B1', seen: true, first: true }));
  }
}

afterEach(() => {
  cleanup();
  stopEngine();
});

async function show(blinks = new FakeBlinks()) {
  const server = new FakeJmap();
  blinks.serve(server);
  const socket = fakeSocket();
  startTestEngine({ server, sources: [source], transport: socket.transport });
  const route = manifest.routes[0]!;
  const { default: Screen } = await route.load();
  render(
    <>
      <Screen params={{}} query={{}} />
      <DialogHost />
    </>,
  );
  return { blinks, socket };
}

describe('blinks page', () => {
  it('shows your blinks with who saw them, and everyone’s rings in order', async () => {
    expect(manifest.routes[0]?.path).toBe('/blinks');
    expect(manifest.nav).toEqual({ order: 35, path: '/blinks' });
    await show();
    expect(screen.getByRole('heading', { level: 1, name: 'Blinks' })).toBeTruthy();
    const mine = screen.getByRole('region', { name: 'Your blinks' });
    expect(await within(mine).findByText('Seen by 3')).toBeTruthy();
    const rings = await screen.findByRole('list', { name: 'From people you chat with' });
    await waitFor(() => expect(within(rings).getAllByRole('listitem')).toHaveLength(3));
    const names = within(rings)
      .getAllByRole('listitem')
      .map((item) => item.querySelector('.blinks-tile-name')?.textContent);
    expect(names).toEqual(['Ben', 'Cleo', 'Dee']);
    expect(within(rings).getByRole('button', { name: 'Blinks from Ben, 1 new' })).toBeTruthy();
    expect(within(rings).getByRole('button', { name: 'Blinks from Cleo' })).toBeTruthy();
    expect(within(rings).getByText('Muted')).toBeTruthy();
    expect(rings.querySelectorAll('.kit-avatar-ring-new')).toHaveLength(1);
    expect(rings.querySelectorAll('.kit-avatar-ring-seen')).toHaveLength(2);
  });

  it('opens a ring in the viewer', async () => {
    await show();
    fireEvent.click(await screen.findByRole('button', { name: 'Blinks from Ben, 1 new' }));
    expect(await screen.findByText('Text B1')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Reply to Ben…' })).toBeTruthy();
  });

  it('offers a first blink when you have none, and shows nobody else’s when there are none', async () => {
    const blinks = new FakeBlinks();
    blinks.reply = { me: null, rings: [], state: 's0' };
    await show(blinks);
    expect(await screen.findByRole('button', { name: /You have no blinks right now/ })).toBeTruthy();
    expect(await screen.findByText('No blinks right now')).toBeTruthy();
  });

  it('brings in a new ring when a live frame says the rings changed', async () => {
    const blinks = new FakeBlinks();
    blinks.reply = { me: null, rings: [ring('ben')], state: 's1' };
    const { socket } = await show(blinks);
    const rings = await screen.findByRole('list', { name: 'From people you chat with' });
    await waitFor(() => expect(within(rings).getAllByRole('listitem')).toHaveLength(1));
    await waitFor(() => expect(socket.sent.some((frame) => frame.type === 'live_subscribe' && (frame['topics'] as string[]).includes('blinks'))).toBe(true));
    blinks.reply = { me: null, rings: [ring('eve', { latestAt: NOW }), ring('ben')], state: 's2' };
    socket.push({ type: 'live_state', topic: 'blinks', accountId: 'me', changed: { Blink: '~1' }, at: Date.now() });
    await waitFor(() => expect(within(rings).getAllByRole('listitem')).toHaveLength(2));
    expect(within(rings).getByRole('button', { name: 'Blinks from Eve, 1 new' })).toBeTruthy();
  });
});
