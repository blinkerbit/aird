// The JMAP client: batching, back-references, limits, retries and blobs.
import { describe, expect, it, vi } from 'vitest';
import { createHttp } from '@engine/http';
import { JmapClient } from '@engine/jmap/client';
import type { JmapClientOptions } from '@engine/jmap/client';
import type { JmapSession } from '@engine/jmap/types';
import { FakeJmap, headerFormProblem } from '@engine/testing';
import sessionFixture from '../fixtures/jmap/session.json';
import type { FakeJmapOptions } from '@engine/testing';

function setup(options: FakeJmapOptions = {}, extra: Partial<JmapClientOptions> = {}) {
  const server = new FakeJmap(options);
  server.put(
    'Email',
    Array.from({ length: 5 }, (_, index) => ({ id: `e${index + 1}`, subject: `S${index + 1}`, mailboxIds: { inbox: true }, receivedAt: `2026-12-0${index + 1}T00:00:00Z` })),
  );
  const http = createHttp({ xsrf: () => 'x', fetch: server.fetch, base: 'http://aird.test' });
  const onSession = vi.fn();
  const client = new JmapClient({ http, onSession, sleep: () => Promise.resolve(), ...extra });
  return { server, client, onSession };
}

const names = (server: FakeJmap) => server.requests.map((request) => request.methodCalls.map(([name]) => name));

describe('JmapClient', () => {
  it('loads the session once and sends calls of one moment together', async () => {
    const { server, client, onSession } = setup();
    const [a, b] = await Promise.all([
      client.call('Email/get', { accountId: 'a1', ids: ['e1'], properties: ['subject'] }),
      client.call('Mailbox/get', { accountId: 'a1', ids: null }),
    ]);
    expect(a.list).toEqual([{ id: 'e1', subject: 'S1' }]);
    expect(b.list).toEqual([]);
    expect(names(server)).toEqual([['Email/get', 'Mailbox/get']]);
    expect(server.requests[0]?.using).toEqual(['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']);
    expect(onSession).toHaveBeenCalledOnce();
  });

  it('lets a call use the result of another in its batch', async () => {
    const { client } = setup();
    const batch = client.batch();
    const query = batch.call('Email/query', { accountId: 'a1', sort: [{ property: 'receivedAt', isAscending: false }], limit: 2 });
    const get = batch.call('Email/get', { accountId: 'a1', '#ids': query.ref('/ids'), properties: ['subject'] });
    await expect(get).resolves.toMatchObject({ list: [{ id: 'e5', subject: 'S5' }, { id: 'e4', subject: 'S4' }] });
    expect((await query).ids).toEqual(['e5', 'e4']);
  });

  it('splits a /get over the server limit and merges the answers', async () => {
    const { server, client } = setup({ maxObjectsInGet: 2 });
    const result = await client.call('Email/get', { accountId: 'a1', ids: ['e1', 'e2', 'e3', 'e4', 'e5', 'gone'], properties: ['subject'] });
    expect((result.list as { id: string }[]).map((item) => item.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(result.notFound).toEqual(['gone']);
    expect(names(server)).toEqual([['Email/get', 'Email/get', 'Email/get']]);
  });

  it('splits a /set over the server limit', async () => {
    const { server, client } = setup({ maxObjectsInSet: 2 });
    const result = await client.call('Email/set', {
      accountId: 'a1',
      update: { e1: { 'keywords/$seen': true }, e2: { 'keywords/$seen': true }, e3: { 'keywords/$seen': true } },
      destroy: ['e5'],
    });
    expect(Object.keys(result.updated as object)).toEqual(['e1', 'e2', 'e3']);
    expect(result.destroyed).toEqual(['e5']);
    expect(server.get('Email', 'e3')?.keywords).toEqual({ $seen: true });
    expect(names(server)).toEqual([['Email/set', 'Email/set']]);
  });

  it('keeps requests within the calls-per-request limit', async () => {
    const { server, client } = setup({ maxCallsInRequest: 2 });
    await Promise.all(['e1', 'e2', 'e3'].map((id) => client.call('Email/get', { accountId: 'a1', ids: [id] })));
    expect(names(server)).toEqual([['Email/get', 'Email/get'], ['Email/get']]);
  });

  it("waits out the server's rate limit and tries again", async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const { server, client } = setup({}, { sleep });
    await client.session();
    server.failNext({ status: 429, body: { type: 'urn:aird:gateway:rateLimited', retryAfter: 3 } });
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'] })).resolves.toMatchObject({ list: [{ id: 'e1' }] });
    expect(sleep).toHaveBeenCalledWith(3000);
  });

  it('waits when Stalwart is busy with the same person\'s other requests, but not on a final limit', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const { server, client } = setup({}, { sleep });
    await client.session();
    // As recorded through the gateway (web/tests/fixtures/jmap/concurrency-limit.json): HTTP 400, no Retry-After.
    const busy = { type: 'urn:ietf:params:jmap:error:limit', status: 400, detail: 'The request exceeds the maximum number of concurrent requests.', limit: 'maxConcurrentRequests' };
    const problem = { 'Content-Type': 'application/problem+json' };
    server.failNext({ status: 400, headers: problem, body: busy });
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'] })).resolves.toMatchObject({ list: [{ id: 'e1' }] });
    expect(sleep).toHaveBeenCalledWith(1000);
    server.failNext({ status: 400, headers: problem, body: { ...busy, limit: 'maxSizeRequest', detail: 'Too big.' } });
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'] })).rejects.toMatchObject({ code: 'jmap', jmapType: 'limit' });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("never has more requests out at once than the session's maxConcurrentRequests", async () => {
    const server = new FakeJmap({ maxObjectsInGet: 1, maxCallsInRequest: 1 });
    server.put('Email', Array.from({ length: 6 }, (_, index) => ({ id: `e${index + 1}`, subject: `S${index + 1}`, mailboxIds: { inbox: true }, receivedAt: '2026-12-01T00:00:00Z' })));
    let out = 0;
    let most = 0;
    const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      out += 1;
      most = Math.max(most, out);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return await server.fetch(input, init);
      } finally {
        out -= 1;
      }
    };
    const client = new JmapClient({ http: createHttp({ xsrf: () => 'x', fetch, base: 'http://aird.test' }), sleep: () => Promise.resolve() });
    await client.session();
    most = 0;
    // One id per call and one call per request: six requests, the fake's session allows four at once.
    const result = await client.call('Email/get', { accountId: 'a1', ids: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'] });
    expect(result.list).toHaveLength(6);
    expect(server.requests).toHaveLength(6);
    expect(most).toBe(4);
  });

  it('fails one call without failing the rest of its request', async () => {
    const { server, client } = setup();
    server.failMethod('Mailbox/get', 'forbidden');
    const [mail, boxes] = await Promise.allSettled([client.call('Email/get', { accountId: 'a1', ids: ['e1'] }), client.call('Mailbox/get', { accountId: 'a1', ids: null })]);
    expect(mail.status).toBe('fulfilled');
    expect(boxes).toMatchObject({ status: 'rejected', reason: { code: 'jmap', jmapType: 'forbidden' } });
  });

  it("refuses methods the session doesn't offer without asking the server", async () => {
    const { server, client } = setup();
    await client.session();
    await expect(client.call('ContactCard/parse', { accountId: 'a1', blobIds: ['b1'] })).rejects.toMatchObject({ code: 'jmap', jmapType: 'unknownMethod' });
    expect(server.requests).toHaveLength(0);
  });

  it("sends Stalwart's own methods to an account that lists them", async () => {
    const { server, client } = setup();
    server.put('x:CalendarSettings', [{ id: 'singleton', workingHours: [] }]);
    const answer = await client.call('x:CalendarSettings/get', { accountId: 'a1', ids: null });
    expect(answer).toMatchObject({ list: [{ id: 'singleton' }] });
    expect(server.requests.at(-1)?.using).toContain('urn:stalwart:jmap');
    // Not to an account that doesn't (or none).
    await expect(client.call('x:CalendarSettings/get', { accountId: 'elsewhere', ids: null })).rejects.toMatchObject({ jmapType: 'unknownMethod' });
    await expect(client.call('x:CalendarSettings/get', { ids: null })).rejects.toMatchObject({ jmapType: 'unknownMethod' });
    expect(server.requests).toHaveLength(1);
  });

  it("refuses Stalwart's methods on a server that isn't Stalwart", async () => {
    const { server, client } = setup({ stalwart: false });
    await client.session();
    await expect(client.call('x:CalendarSettings/get', { accountId: 'a1', ids: null })).rejects.toMatchObject({ jmapType: 'unknownMethod' });
    expect(server.requests).toHaveLength(0);
  });

  it('lays out the fake session the way the recorded one is', () => {
    const recorded = (sessionFixture as { response: { body: JmapSession } }).response.body;
    const fake = new FakeJmap().session();
    const names = (record: Readonly<Record<string, unknown>>) => Object.keys(record).sort((a, b) => a.localeCompare(b));
    expect(names(fake.capabilities)).toEqual(names(recorded.capabilities));
    const [recordedAccount] = Object.values(recorded.accounts).filter((account) => account.isPersonal);
    expect(names(Object.values(fake.accounts)[0]?.accountCapabilities ?? {})).toEqual(names(recordedAccount?.accountCapabilities ?? {}));
    expect(names(fake.primaryAccounts)).toEqual(names(recorded.primaryAccounts));
  });

  it('marks stale states as cannot_calculate_changes', async () => {
    const { client } = setup();
    await expect(client.call('Email/changes', { accountId: 'a1', sinceState: '0' })).rejects.toMatchObject({ code: 'cannot_calculate_changes' });
  });

  it('uploads and downloads blobs', async () => {
    const { client } = setup({}, { xhrUploads: false });
    const uploaded = await client.upload('a1', new Blob(['hello'], { type: 'text/plain' }));
    expect(uploaded).toMatchObject({ accountId: 'a1', size: 5, type: 'text/plain' });
    const blob = await client.download('a1', uploaded.blobId, { name: 'hello.txt', type: 'text/plain' });
    expect(await blob.text()).toBe('hello');
  });
});

describe('header forms', () => {
  it('knows which forms the server takes for each header (RFC 8621 4.1.2)', () => {
    expect(headerFormProblem('header:Received:asText:all')).toMatch(/Received takes only raw/);
    expect(headerFormProblem('header:Return-Path:asAddresses')).toMatch(/takes only raw$/);
    expect(headerFormProblem('header:Subject:asAddresses')).toMatch(/takes only raw, text/);
    expect(headerFormProblem('header:list-unsubscribe:asText')).toMatch(/takes only raw, urls/);
    expect(headerFormProblem('header:X-Thing:asNumber')).toMatch(/unknown form/);
    expect(headerFormProblem('header:Bad Name')).toMatch(/not a header property/);
    const fine = ['subject', 'header:Received:all', 'header:Return-Path', 'header:Received:asRaw:all', 'header:List-Id:asText', 'header:List-Unsubscribe:asURLs', 'header:X-Spam-Score:asText:all', 'header:Delivered-To:asAddresses:all', 'header:Message-ID:asMessageIds', 'header:Date:asDate', 'header:from:asGroupedAddresses'];
    for (const property of fine) expect(headerFormProblem(property), property).toBeNull();
  });

  it('refuses the whole Email/get over one form the header does not take, as Stalwart does', async () => {
    const { server, client } = setup();
    server.put('Email', [{ id: 'e1', subject: 'Hi', receivedAt: '2026-12-01T10:00:00Z', mailboxIds: { inbox: true } }]);
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'], properties: ['subject', 'header:Received:asText:all'] })).rejects.toMatchObject({
      code: 'jmap',
      jmapType: 'invalidArguments',
    });
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'], properties: ['subject'], bodyProperties: ['partId', 'header:Subject:asDate'] })).rejects.toMatchObject({
      jmapType: 'invalidArguments',
    });
    await expect(client.call('Email/get', { accountId: 'a1', ids: ['e1'], properties: ['subject', 'header:Received:all', 'header:List-Unsubscribe:asURLs'] })).resolves.toMatchObject({
      list: [{ id: 'e1', subject: 'Hi' }],
    });
  });

  it('refuses to create an email that sets a header in a form it does not take', async () => {
    const { server, client } = setup();
    const before = server.all('Email').length;
    const answer = await client.call('Email/set', {
      accountId: 'a1',
      create: {
        ok: { subject: 'Read receipt', 'header:Disposition-Notification-To:asAddresses': [{ email: 'ana@example.com' }], 'header:Importance:asText': 'high', 'header:X-Priority:asText': '1' },
        bad: { subject: 'Nope', 'header:Subject:asAddresses': [{ email: 'x@example.com' }] },
      },
    });
    expect(Object.keys(answer.created ?? {})).toEqual(['ok']);
    expect(answer).toMatchObject({ notCreated: { bad: { type: 'invalidProperties', properties: ['header:Subject:asAddresses'] } } });
    expect(server.all('Email')).toHaveLength(before + 1);
    expect(server.all('Email').some((email) => email.subject === 'Nope')).toBe(false);
  });
});
