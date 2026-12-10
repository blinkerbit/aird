import { afterEach, describe, expect, it } from 'vitest';
import { CAPABILITIES, isEngineError, stopEngine } from '@engine';
import type { JmapSession } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { startTestEngine } from '@engine/testing';
import { stalwartJmap } from './stalwart';
import { StalwartJmap } from './stalwart.testing';

/** A server that, unlike Stalwart, also lists the capability in the session. */
class ListedJmap extends StalwartJmap {
  override session(): JmapSession {
    const base = super.session();
    return { ...base, capabilities: { ...base.capabilities, [CAPABILITIES.stalwart]: {} } };
  }
}

const rule = { id: 'r1', name: 'Receipts', isEnabled: true, position: 0, conditions: {}, actions: {} };
const sentMethods = (server: StalwartJmap) => server.requests.flatMap((request) => request.methodCalls.map(([method]) => method));

afterEach(() => stopEngine());

describe('stalwartJmap', () => {
  it('runs Stalwart\'s own methods although the session lists their capability only under each account', async () => {
    const server = new StalwartJmap();
    server.put('x:MailRule', [rule]);
    startTestEngine({ server });
    const [result] = await stalwartJmap([['x:MailRule/get', { accountId: server.accountId, ids: null }]]);
    expect(result?.list).toEqual([expect.objectContaining({ id: 'r1', name: 'Receipts' })]);
    const sent = server.requests.find((request) => request.methodCalls.some(([method]) => method === 'x:MailRule/get'));
    expect(sent?.using).toEqual(['urn:ietf:params:jmap:core', CAPABILITIES.stalwart]);
  });

  it('takes the engine\'s own route when the session lists the capability', async () => {
    const server = new ListedJmap();
    server.put('x:MailRule', [rule]);
    startTestEngine({ server });
    const [result] = await stalwartJmap([['x:MailRule/get', { accountId: server.accountId, ids: null }]]);
    expect(result?.list).toHaveLength(1);
    expect(sentMethods(server).filter((method) => method === 'x:MailRule/get')).toHaveLength(1);
  });

  it('turns an error answer into an engine error', async () => {
    const server = new StalwartJmap();
    server.failMethod('x:MailRule/set', 'forbidden', 'Not yours.');
    startTestEngine({ server });
    const failed = await stalwartJmap([['x:MailRule/set', { accountId: server.accountId, destroy: ['r1'] }]]).catch((error: unknown) => error);
    expect(isEngineError(failed)).toBe(true);
    expect(failed).toMatchObject({ jmapType: 'forbidden', message: 'Not yours.' });
  });
});
