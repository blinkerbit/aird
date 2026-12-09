// The wire schema is the contract between the server and the web app: it must
// compile, accept well-formed messages and reject anything extra.
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import allowlist from '../../aird/next/contracts/gateway_allowlist.json';
import schema from '../../aird/next/contracts/wire.schema.json';

const ajv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: true });
ajv.addSchema(schema);
const check = (name: string, value: unknown) =>
  ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);

describe('wire.schema.json', () => {
  it('accepts well-formed messages', () => {
    expect(check('LiveSubscribe', { type: 'live_subscribe', topics: ['mail:a1', 'settings'] })).toBe(true);
    expect(
      check('LiveState', { type: 'live_state', topic: 'mail:a1', changed: { Email: 's9' }, at: 1 }),
    ).toBe(true);
    expect(
      check('DragPayload', {
        v: 1,
        source: 'mail',
        effect: 'copy',
        items: [{ kind: 'mail.email', id: 'M1', title: 'Plan' }],
      }),
    ).toBe(true);
    expect(
      check('PushPayloadV2', {
        v: 2,
        notifyId: 'n1',
        kind: 'mail.new',
        title: 'Ana',
        url: '/mail',
        actions: [{ id: 'archive', title: 'Archive', endpoint: '/api/mail/act', token: 'x'.repeat(16) }],
      }),
    ).toBe(true);
  });

  it('rejects unknown fields, bad topics and off-site links', () => {
    expect(check('LiveSubscribe', { type: 'live_subscribe', topics: [], extra: 1 })).toBe(false);
    expect(check('LiveSubscribe', { type: 'live_subscribe', topics: ['Mail Topic'] })).toBe(false);
    expect(check('Notify', { type: 'notify', notifyId: 'n', kind: 'mail.new', title: 't', at: 1, url: 'https://x' })).toBe(false);
    expect(check('TagRef', { id: 't', name: 'Work', color: '#ff0000' })).toBe(false);
  });

  it('never allows a method on the always-refused list', () => {
    const refused = new Set(allowlist.alwaysRefused.methods);
    expect(allowlist.allowed.filter((method) => refused.has(method))).toEqual([]);
    expect(allowlist.allowed.some((method) => method.startsWith('PushSubscription/'))).toBe(false);
  });
});
