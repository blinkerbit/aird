// Two tabs of one person: one cache (IndexedDB), one leader, changes from one
// tab showing in the other, and changes a closed tab left behind sent by the
// leader.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Engine, QuerySpec, Where } from '@engine';
import { FakeJmap, fakeChannels, fakeLocks, fakeSocket, startTestTab } from '@engine/testing';

const EMAIL: Where = { source: 'jmap', account: 'a1', type: 'Email' };
const INBOX: QuerySpec = {
  ...EMAIL,
  filter: { inMailbox: 'inbox' },
  sort: [{ property: 'receivedAt', isAscending: false }],
  properties: ['subject', 'keywords', 'mailboxIds', 'receivedAt'],
};

const open: Engine[] = [];
let users = 0;

function browser() {
  const server = new FakeJmap();
  server.put('Email', [
    { id: 'e1', mailboxIds: { inbox: true }, keywords: {}, subject: 'Hello', receivedAt: '2026-12-01T10:00:00Z' },
    { id: 'e2', mailboxIds: { inbox: true }, keywords: {}, subject: 'Lunch', receivedAt: '2026-12-02T10:00:00Z' },
  ]);
  users += 1;
  const shared = { server, user: `tabs-${users}`, locks: fakeLocks(), channel: fakeChannels() };
  const tab = (transport?: ReturnType<typeof fakeSocket>['transport']) => {
    const engine = startTestTab(transport ? { ...shared, transport } : shared);
    open.push(engine);
    return engine;
  };
  return { server, tab };
}

async function inbox(engine: Engine) {
  const query = engine.query(INBOX);
  await vi.waitFor(() => expect(query.view.value.status).toBe('ready'));
  return query;
}

afterEach(() => {
  for (const engine of open.splice(0)) engine.stop();
});

describe('tabs', () => {
  it('chooses one leader and hands over when it closes', async () => {
    const { tab } = browser();
    const first = tab();
    await vi.waitFor(() => expect(first.status.value.leader).toBe(true));
    const second = tab();
    await second.ready;
    expect(second.status.value).toMatchObject({ ready: true, leader: false, storage: 'idb' });
    first.stop();
    await vi.waitFor(() => expect(second.status.value.leader).toBe(true));
  });

  it('shows new mail in another tab when the leader is asleep', async () => {
    const { server, tab } = browser();
    const leader = tab(fakeSocket().transport);
    await vi.waitFor(() => expect(leader.status.value.leader).toBe(true));
    await inbox(leader);
    const socket = fakeSocket();
    const shown = tab(socket.transport);
    const list = await inbox(shown);
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'live_subscribe', topics: ['mail:a1'] }));

    // Only the open tab hears it: the leader's page is frozen.
    server.put('Email', [{ id: 'e3', mailboxIds: { inbox: true }, keywords: {}, subject: 'New', receivedAt: '2026-12-03T10:00:00Z' }]);
    socket.push({ type: 'live_state', topic: 'mail:a1', accountId: 'a1', changed: { Email: server.state('Email') } });
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['e3', 'e2', 'e1']), { timeout: 4000 });
  });

  it("shows one tab's change in the other, before and after it is sent", async () => {
    const { server, tab } = browser();
    const first = tab();
    const second = tab();
    const [listA, listB] = await Promise.all([inbox(first), inbox(second)]);
    expect(listA.view.value.ids).toEqual(['e2', 'e1']);
    expect(listB.view.value.ids).toEqual(['e2', 'e1']);

    const change = second.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true }, e2: { 'mailboxIds/inbox': null, 'mailboxIds/trash': true } } });
    await vi.waitFor(() => expect(first.record(EMAIL, 'e1').value?.keywords).toEqual({ $seen: true }));
    await vi.waitFor(() => expect(listA.view.value.ids).toEqual(['e1']));
    await change.done;
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
    // Once sent, the first tab shows the server's copy (its queued copy is gone).
    await vi.waitFor(() => expect(first.outbox.value).toEqual([]));
    expect(first.record(EMAIL, 'e1').value?.keywords).toEqual({ $seen: true });
    await vi.waitFor(() => expect(listA.view.value).toMatchObject({ ids: ['e1'], total: 1 }));
  });

  it('reads what another tab cached without asking the server', async () => {
    const { server, tab } = browser();
    const first = tab();
    await inbox(first);
    const asked = server.requests.length;
    const second = tab();
    const list = second.query(INBOX);
    // Cached first (stale until the server confirms).
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['e2', 'e1']));
    expect(second.record(EMAIL, 'e2').value).toMatchObject({ subject: 'Lunch' });
    await vi.waitFor(() => expect(list.view.value.stale).toBe(false));
    // Confirming asked only what changed, not the whole list again.
    const calls = server.requests.slice(asked).flatMap((request) => request.methodCalls.map(([name]) => name));
    expect(calls).toEqual(['Email/queryChanges']);
  });

  it('sends what a closed tab left behind', async () => {
    const { server, tab } = browser();
    const leader = tab();
    await vi.waitFor(() => expect(leader.status.value.leader).toBe(true));
    const other = tab();
    await inbox(other);
    // The other tab is signed out, so its change waits; then the tab closes.
    server.failNext('login');
    const change = other.change({ ...EMAIL, update: { e1: { 'keywords/$flagged': true } } });
    await change.queued;
    await vi.waitFor(() => expect(other.status.value.auth).toBe('expired'));
    await vi.waitFor(() => expect(leader.outbox.value).toHaveLength(1));
    expect(server.get('Email', 'e1')?.keywords).toEqual({});
    other.stop();
    await vi.waitFor(() => expect(server.get('Email', 'e1')?.keywords).toEqual({ $flagged: true }));
    await vi.waitFor(() => expect(leader.outbox.value).toEqual([]));
  });
});
