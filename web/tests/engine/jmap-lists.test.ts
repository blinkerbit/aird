// JMAP types listed whole with /get (calendars, address books, identities, …)
// and types without /changes (vacation reply, Sieve scripts): they list,
// filter, sort and follow live changes like any other type. The fake server
// answers unknownMethod where Stalwart 1.2.2 does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
import type { QuerySpec, Where } from '@engine';
import { FakeJmap, fakeSocket, startTestEngine } from '@engine/testing';

const CALENDAR: Where = { source: 'jmap', account: 'a1', type: 'Calendar' };
const VACATION: Where = { source: 'jmap', account: 'a1', type: 'VacationResponse' };
const SIEVE: Where = { source: 'jmap', account: 'a1', type: 'SieveScript' };

const SUBSCRIBED: QuerySpec = {
  ...CALENDAR,
  filter: { isSubscribed: true },
  sort: [{ property: 'sortOrder' }, { property: 'name' }],
  properties: ['name', 'color'],
};

function calendars(): FakeJmap {
  const server = new FakeJmap();
  server.put('Calendar', [
    { id: 'c1', name: 'Work', color: '#0a0', sortOrder: 2, isSubscribed: true },
    { id: 'c2', name: 'Home', color: '#00a', sortOrder: 1, isSubscribed: true },
    { id: 'c3', name: 'Holidays', color: '#a00', sortOrder: 0, isSubscribed: false },
    { id: 'c4', name: 'Birthdays', color: '#aa0', sortOrder: 1, isSubscribed: true },
  ]);
  return server;
}

const methods = (server: FakeJmap) => server.requests.flatMap((request) => request.methodCalls.map(([name]) => name));
const live = (server: FakeJmap, type: string) => ({ type: 'live_state' as const, topic: 'mail:a1', accountId: 'a1', changed: { [type]: server.state(type) } });

afterEach(() => {
  stopEngine();
});

describe('types listed whole', () => {
  it('lists with one /get, filtering and sorting here, and fetches what the filter and sort read', async () => {
    const server = calendars();
    const { engine } = startTestEngine({ server });
    const list = engine.query(SUBSCRIBED);
    await vi.waitFor(() => expect(list.view.value.status).toBe('ready'));
    // sortOrder 1 twice: name breaks the tie.
    expect(list.view.value.ids).toEqual(['c4', 'c2', 'c1']);
    expect(list.view.value.total).toBe(3);
    expect(engine.record(CALENDAR, 'c2').value).toMatchObject({ name: 'Home', color: '#00a' });
    expect(methods(server)).not.toContain('Calendar/query');
    const get = server.requests.flatMap((request) => request.methodCalls).find(([name]) => name === 'Calendar/get');
    expect(get?.[1]).toMatchObject({ ids: null });
    expect(new Set((get?.[1] as { properties: string[] }).properties)).toEqual(new Set(['color', 'id', 'isSubscribed', 'name', 'sortOrder']));
    list.close();
  });

  it('lists again when the type changes elsewhere', async () => {
    const server = calendars();
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const list = engine.query(SUBSCRIBED);
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['c4', 'c2', 'c1']));
    await vi.waitFor(() => expect(socket.sent).toContainEqual({ type: 'live_subscribe', topics: ['mail:a1'] }));

    server.put('Calendar', [{ id: 'c5', name: 'Gym', color: '#0aa', sortOrder: 0, isSubscribed: true }]);
    server.patch('Calendar', 'c1', { isSubscribed: false });
    socket.push(live(server, 'Calendar'));

    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['c5', 'c4', 'c2']));
    expect(engine.record(CALENDAR, 'c5').value).toMatchObject({ name: 'Gym' });
    expect(methods(server)).not.toContain('Calendar/query');
    expect(methods(server)).not.toContain('Calendar/queryChanges');
    list.close();
  });

  it('turns down filters it cannot apply', async () => {
    const { engine } = startTestEngine({ server: calendars() });
    const list = engine.query({ ...CALENDAR, filter: { operator: 'OR', conditions: [{ isSubscribed: true }] } });
    await vi.waitFor(() => expect(list.view.value.status).toBe('error'));
    expect(list.view.value.error).toMatchObject({ code: 'bad_request' });
    list.close();
  });
});

describe('types without /changes', () => {
  it('reloads the vacation reply when it changes elsewhere', async () => {
    const server = new FakeJmap();
    server.put('VacationResponse', [{ id: 'singleton', isEnabled: false, subject: 'Away' }]);
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const list = engine.query(VACATION);
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['singleton']));
    expect(engine.record(VACATION, 'singleton').value).toMatchObject({ isEnabled: false });
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));

    server.patch('VacationResponse', 'singleton', { isEnabled: true });
    socket.push(live(server, 'VacationResponse'));

    await vi.waitFor(() => expect(engine.record(VACATION, 'singleton').value).toMatchObject({ isEnabled: true }));
    expect(methods(server)).not.toContain('VacationResponse/changes');
    expect(methods(server)).not.toContain('VacationResponse/query');
    list.close();
  });

  it('reloads instead of failing when a server lacks /changes for a type', async () => {
    const server = calendars();
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const list = engine.query(SUBSCRIBED);
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['c4', 'c2', 'c1']));
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));

    server.failMethod('Calendar/changes', 'unknownMethod');
    server.patch('Calendar', 'c2', { name: 'House' });
    socket.push(live(server, 'Calendar'));

    await vi.waitFor(() => expect(engine.record(CALENDAR, 'c2').value).toMatchObject({ name: 'House' }));
    // The type's cache was dropped and the list asked again.
    const wholeGets = server.requests.flatMap((request) => request.methodCalls).filter(([name, args]) => name === 'Calendar/get' && args.ids === null);
    expect(wholeGets.length).toBeGreaterThanOrEqual(2);
    expect(list.view.value.ids).toEqual(['c4', 'c2', 'c1']);
    expect(list.view.value.error).toBeNull();
    list.close();
  });

  it('lists Sieve scripts with /query and reloads them when they change', async () => {
    const server = new FakeJmap();
    server.put('SieveScript', [{ id: 's1', name: 'aird', isActive: true }]);
    const socket = fakeSocket();
    const { engine } = startTestEngine({ server, transport: socket.transport });
    const list = engine.query({ ...SIEVE, sort: [{ property: 'name' }] });
    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['s1']));
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));

    server.put('SieveScript', [{ id: 's0', name: 'a-first', isActive: false }]);
    socket.push(live(server, 'SieveScript'));

    await vi.waitFor(() => expect(list.view.value.ids).toEqual(['s0', 's1']));
    expect(engine.record(SIEVE, 's0').value).toMatchObject({ name: 'a-first' });
    expect(methods(server)).toContain('SieveScript/query');
    expect(methods(server)).not.toContain('SieveScript/changes');
    list.close();
  });
});
