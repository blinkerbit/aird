// The whole engine on the page (the same core the worker runs) against the fake
// JMAP server: lists, changes with undo, offline and signed-out changes,
// conflicts, and changes made elsewhere arriving over the live socket.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import type { Engine, QuerySpec, Where } from '@engine';
import { FakeJmap, fakeSocket, startTestEngine } from '@engine/testing';

const EMAIL: Where = { source: 'jmap', account: 'a1', type: 'Email' };
const CARD: Where = { source: 'jmap', account: 'a1', type: 'ContactCard' };

const INBOX: QuerySpec = {
  ...EMAIL,
  filter: { inMailbox: 'inbox' },
  sort: [{ property: 'receivedAt', isAscending: false }],
  properties: ['subject', 'keywords', 'mailboxIds', 'receivedAt', 'threadId'],
};

function seeded(): FakeJmap {
  const server = new FakeJmap();
  server.put('Email', [
    { id: 'e1', threadId: 't1', mailboxIds: { inbox: true }, keywords: {}, subject: 'Hello', receivedAt: '2026-12-01T10:00:00Z' },
    { id: 'e2', threadId: 't2', mailboxIds: { inbox: true }, keywords: { $seen: true }, subject: 'Lunch', receivedAt: '2026-12-02T10:00:00Z' },
    { id: 'e3', threadId: 't3', mailboxIds: { archive: true }, keywords: {}, subject: 'Old', receivedAt: '2026-11-01T10:00:00Z' },
  ]);
  return server;
}

async function openInbox(engine: Engine) {
  const inbox = engine.query(INBOX);
  await vi.waitFor(() => expect(inbox.view.value.status).toBe('ready'));
  return inbox;
}

const sets = (server: FakeJmap, method = 'Email/set') => server.requests.filter((request) => request.methodCalls.some(([name]) => name === method)).length;

function goOffline(engine: Engine) {
  Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
  window.dispatchEvent(new Event('offline'));
  return vi.waitFor(() => expect(engine.status.value.online).toBe(false));
}

function goOnline() {
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  window.dispatchEvent(new Event('online'));
}

afterEach(() => {
  stopEngine();
  Reflect.deleteProperty(navigator, 'onLine');
});

describe('engine', () => {
  it('lists records in order and mirrors them on the page', async () => {
    const { engine } = startTestEngine({ server: seeded() });
    const inbox = await openInbox(engine);
    expect(inbox.view.value.ids).toEqual(['e2', 'e1']);
    expect(inbox.view.value.total).toBe(2);
    expect(inbox.view.value.stale).toBe(false);
    expect(engine.record(EMAIL, 'e2').value).toMatchObject({ subject: 'Lunch' });
    expect(engine.status.value).toMatchObject({ ready: true, leader: true, storage: 'memory' });
  });

  it('keeps the records when a screen swaps a list for one that shows them too', async () => {
    // A screen that mounts again opens its new query before the old one closes.
    const { engine } = startTestEngine({ server: seeded() });
    const first = await openInbox(engine);
    const second = engine.query(INBOX);
    first.close();
    await vi.waitFor(() => expect(second.view.value.status).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.view.value.ids).toEqual(['e2', 'e1']);
    expect(engine.record(EMAIL, 'e2').value).toMatchObject({ subject: 'Lunch' });
    expect(engine.record(EMAIL, 'e1').value).toMatchObject({ subject: 'Hello' });
  });

  it('lets go of records once nothing shows them', async () => {
    const { engine } = startTestEngine({ server: seeded() });
    const inbox = await openInbox(engine);
    const before = engine.record(EMAIL, 'e2');
    inbox.close();
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e2')).not.toBe(before));
    expect(engine.record(EMAIL, 'e2').value).toBeUndefined();
  });

  it('sends a record again when a list shows it after nothing did', async () => {
    const { engine } = startTestEngine({ server: seeded() });
    const first = await openInbox(engine);
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await openInbox(engine);
    expect(second.view.value.ids).toEqual(['e2', 'e1']);
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e2').value).toMatchObject({ subject: 'Lunch' }));
  });

  it('sends the query and its records in one request', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const first = server.requests[0];
    expect(first?.methodCalls.map(([name]) => name)).toEqual(['Email/query', 'Email/get']);
  });

  it('shows a change at once, then sends it', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } } });
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e1').value?.keywords).toEqual({ $seen: true }));
    await change.done;
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
    await vi.waitFor(() => expect(engine.status.value.pending).toBe(0));
  });

  it('shows a change by the time it is queued, and takes it back by the time undo answers', async () => {
    // Answers and events cross on different ports. A screen that closes on
    // `queued` and reads the record must see the change (Calendar's settings
    // dialog, opened again at once, showed the old shares).
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const record = engine.record(EMAIL, 'e1');
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$flagged': true, subject: 'Hello again' } }, holdMs: 60_000, label: 'Flag' });
    await change.queued;
    expect(record.value).toMatchObject({ subject: 'Hello again', keywords: { $flagged: true } });
    await change.undo();
    expect(record.value).toMatchObject({ subject: 'Hello', keywords: {} });
    await expect(change.done).rejects.toMatchObject({ code: 'aborted' });
    expect(sets(server)).toBe(0);
  });

  it('cancels a held change on undo without sending it', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$flagged': true } }, holdMs: 60_000, label: 'Flag' });
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e1').value?.keywords).toEqual({ $flagged: true }));
    expect(engine.outbox.value).toEqual([expect.objectContaining({ id: change.id, label: 'Flag', status: 'pending' })]);
    await change.undo();
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e1').value?.keywords).toEqual({}));
    await expect(change.done).rejects.toMatchObject({ code: 'aborted' });
    expect(sets(server)).toBe(0);
  });

  it('sends the reverse when a sent change is undone', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const change = engine.change({ ...EMAIL, update: { e2: { 'keywords/$seen': null, 'keywords/$flagged': true } } });
    await change.done;
    expect(server.get('Email', 'e2')?.keywords).toEqual({ $flagged: true });
    await change.undo();
    await vi.waitFor(() => expect(server.get('Email', 'e2')?.keywords).toEqual({ $seen: true }));
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e2').value?.keywords).toEqual({ $seen: true }));
  });

  it('takes a moved message out of the list at once', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    const inbox = await openInbox(engine);
    const change = engine.change({ ...EMAIL, update: { e1: { 'mailboxIds/inbox': null, 'mailboxIds/archive': true } } });
    await vi.waitFor(() => expect(inbox.view.value.ids).toEqual(['e2']));
    expect(inbox.view.value.total).toBe(1);
    await change.done;
    // The list is asked again and agrees.
    await vi.waitFor(() => expect(server.requests.some((request) => request.methodCalls.some(([name]) => name === 'Email/queryChanges'))).toBe(true));
    await vi.waitFor(() => expect(inbox.view.value).toMatchObject({ ids: ['e2'], total: 1 }));
  });

  it('lists a new record as pending, then in its place', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    const inbox = await openInbox(engine);
    const draft = { threadId: 't9', mailboxIds: { inbox: true }, keywords: {}, subject: 'Draft', receivedAt: '2026-12-03T10:00:00Z' };
    const held = engine.change({ ...EMAIL, create: { c1: draft }, holdMs: 60_000 });
    await vi.waitFor(() => expect(inbox.view.value.pending).toEqual([expect.objectContaining({ id: '#c1', subject: 'Draft' })]));
    await held.undo();
    await vi.waitFor(() => expect(inbox.view.value.pending).toEqual([]));

    const change = engine.change({ ...EMAIL, create: { c2: draft } });
    const { created } = await change.done;
    expect(created.c2).toMatch(/^email/);
    await vi.waitFor(() => expect(inbox.view.value).toMatchObject({ ids: [created.c2, 'e2', 'e1'], pending: [], total: 3 }));
    expect(engine.record(EMAIL, created.c2 ?? '').value).toMatchObject({ subject: 'Draft' });
  });

  it('keeps changes made offline and sends them when back online', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    server.failNext('offline');
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } } });
    await vi.waitFor(() => expect(engine.status.value).toMatchObject({ online: false, pending: 1 }));
    expect(server.get('Email', 'e1')?.keywords).toEqual({});
    goOnline();
    await change.done;
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
  });

  it('holds changes while signed out and sends them after signing in again', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    server.failNext('login');
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } } });
    await vi.waitFor(() => expect(engine.status.value.auth).toBe('expired'));
    expect(server.get('Email', 'e1')?.keywords).toEqual({});
    engine.resume();
    await change.done;
    expect(engine.status.value.auth).toBe('ok');
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
  });

  it('asks before overwriting what someone else changed while offline', async () => {
    const server = new FakeJmap();
    server.put('ContactCard', [{ id: 'k1', name: { full: 'Ben Ray' } }]);
    const { engine } = startTestEngine({ server });
    const card = engine.watch(CARD, ['k1']);
    await vi.waitFor(() => expect(card.state.value.status).toBe('ready'));
    await goOffline(engine);
    const change = engine.change({ ...CARD, update: { k1: { 'name/full': 'Ben R.' } } });
    await vi.waitFor(() => expect(engine.record(CARD, 'k1').value?.name).toEqual({ full: 'Ben R.' }));
    server.patch('ContactCard', 'k1', { 'name/full': 'Benjamin Ray' });
    goOnline();
    await vi.waitFor(() => expect(engine.outbox.value).toEqual([expect.objectContaining({ status: 'conflict', conflictIds: ['k1'] })]));
    expect(engine.status.value.conflicts).toBe(1);
    // A parked conflict no longer shows over the record.
    await vi.waitFor(() => expect(engine.record(CARD, 'k1').value?.name).toEqual({ full: 'Benjamin Ray' }));
    await engine.keepMine(change.id);
    await change.done;
    expect(server.get('ContactCard', 'k1')?.name).toEqual({ full: 'Ben R.' });
  });

  it('reports a refused change and sends it again on retry', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    const failures: string[] = [];
    engine.onChangeFailed(({ error }) => failures.push(error.jmapType ?? error.code));
    server.failMethod('Email/set', 'serverPartialFail');
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } } });
    await expect(change.done).rejects.toMatchObject({ code: 'jmap', jmapType: 'serverPartialFail' });
    expect(failures).toEqual(['serverPartialFail']);
    expect(engine.outbox.value).toEqual([expect.objectContaining({ id: change.id, status: 'failed' })]);
    // A failed change no longer shows over the record.
    expect(engine.record(EMAIL, 'e1').value?.keywords).toEqual({});
    await engine.retry(change.id);
    await vi.waitFor(() => expect(engine.outbox.value).toEqual([]));
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
  });

  it('keeps what the server took when it refuses part of a change', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await openInbox(engine);
    server.refuse('Email', 'c1', 'overQuota', 'Mailbox full');
    const change = engine.change({ ...EMAIL, update: { e1: { 'keywords/$seen': true } }, create: { c1: { subject: 'x', mailboxIds: { inbox: true } } } });
    await expect(change.done).rejects.toMatchObject({ code: 'jmap', jmapType: 'overQuota', message: 'Mailbox full', items: { c1: { type: 'overQuota' } } });
    expect(server.get('Email', 'e1')?.keywords).toEqual({ $seen: true });
    expect(engine.record(EMAIL, 'e1').value?.keywords).toEqual({ $seen: true });
    await engine.retry(change.id);
    await vi.waitFor(() => expect(engine.outbox.value).toEqual([]));
    const lastSet = server.requests.filter((request) => request.methodCalls.some(([name]) => name === 'Email/set')).at(-1);
    expect(lastSet?.methodCalls[0]?.[1]).toMatchObject({ create: { c1: { subject: 'x' } }, update: null });
    expect(server.all('Email').filter((record) => record.subject === 'x')).toHaveLength(1);
  });

  it('follows changes made elsewhere through the live socket', async () => {
    const server = seeded();
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const inbox = await openInbox(engine);
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'live_subscribe', topics: ['mail:a1'] }));
    expect(engine.status.value.live).toBe(true);

    server.patch('Email', 'e2', { 'keywords/$flagged': true });
    server.put('Email', [{ id: 'e4', threadId: 't4', mailboxIds: { inbox: true }, keywords: {}, subject: 'New', receivedAt: '2026-12-05T10:00:00Z' }]);
    socket.push({ type: 'live_state', topic: 'mail:a1', accountId: 'a1', changed: { Email: server.state('Email') } });

    await vi.waitFor(() => expect(inbox.view.value.ids).toEqual(['e4', 'e2', 'e1']));
    await vi.waitFor(() => expect(engine.record(EMAIL, 'e2').value?.keywords).toEqual({ $seen: true, $flagged: true }));
    expect(engine.record(EMAIL, 'e4').value).toMatchObject({ subject: 'New' });
  });

  it('reloads a type when the server can no longer say what changed', async () => {
    const server = seeded();
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const inbox = await openInbox(engine);
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
    server.remove('Email', ['e2']);
    server.forgetHistory('Email');
    socket.push({ type: 'live_state', topic: 'mail:a1', accountId: 'a1', changed: { Email: server.state('Email') } });
    await vi.waitFor(() => expect(inbox.view.value.ids).toEqual(['e1']));
    expect(engine.record(EMAIL, 'e1').value).toMatchObject({ subject: 'Hello' });
  });

  it('loads more rows as the list scrolls', async () => {
    const server = new FakeJmap();
    server.put(
      'Email',
      Array.from({ length: 30 }, (_, index) => ({
        id: `m${String(index).padStart(2, '0')}`,
        mailboxIds: { inbox: true },
        keywords: {},
        subject: `Message ${index}`,
        receivedAt: new Date(Date.UTC(2026, 10, 1 + index)).toISOString(),
      })),
    );
    const { engine } = startTestEngine({ server });
    const inbox = engine.query({ ...INBOX, pageSize: 10 });
    await vi.waitFor(() => expect(inbox.view.value.status).toBe('ready'));
    expect(inbox.view.value.ids).toHaveLength(10);
    expect(inbox.view.value.total).toBe(30);
    inbox.show(10, 20);
    await vi.waitFor(() => expect(inbox.view.value.ids.filter(Boolean)).toHaveLength(20));
    expect(inbox.view.value.ids[10]).toBe('m19');
    await vi.waitFor(() => expect(engine.record(EMAIL, 'm19').value).toMatchObject({ subject: 'Message 19' }));
  });

  it('answers raw JMAP calls in one request', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await engine.ready;
    const [mail, echo] = await engine.jmap([
      ['Email/get', { accountId: 'a1', ids: ['e1'], properties: ['subject'] }],
      ['Core/echo', { hello: 'world' }],
    ]);
    expect(mail?.list).toEqual([{ id: 'e1', subject: 'Hello' }]);
    expect(echo).toEqual({ hello: 'world' });
    expect(server.requests).toHaveLength(1);
  });

  it('turns a refused JMAP call into an engine error', async () => {
    const server = seeded();
    const { engine } = startTestEngine({ server });
    await engine.ready;
    server.failMethod('Email/get', 'forbidden', 'Not yours');
    await expect(engine.jmap([['Email/get', { accountId: 'a1', ids: ['e1'] }]])).rejects.toMatchObject({ code: 'jmap', jmapType: 'forbidden', message: 'Not yours' });
  });
});
