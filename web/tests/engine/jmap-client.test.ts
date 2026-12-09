// The JMAP client: batching, back-references, limits, retries and blobs.
import { describe, expect, it, vi } from 'vitest';
import { createHttp } from '@engine/http';
import { JmapClient } from '@engine/jmap/client';
import type { JmapClientOptions } from '@engine/jmap/client';
import { FakeJmap } from '@engine/testing';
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
    await expect(client.call('Principal/set', { accountId: 'a1' })).rejects.toMatchObject({ code: 'jmap', jmapType: 'unknownMethod' });
    expect(server.requests).toHaveLength(0);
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
