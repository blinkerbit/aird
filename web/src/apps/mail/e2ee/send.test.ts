// Aird to Aird: when it is encrypted before sending (everyone has a checked
// key, no Bcc, the sender's own mailbox, their switch on), how the draft is
// replaced by an encrypted copy, and that a failure stops the send. The
// engine, lib/e2ee and the key lookup are faked; the keys are real.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PostalMime from 'postal-mime';
import { V4_PUBLIC, V6_PRIVATE, V6_PUBLIC } from './fixtures.testdata';

const world = vi.hoisted(() => ({
  flag: true,
  on: true,
  switchOn: true,
  keys: new Map<string, unknown>(),
  calls: [] as [string, Record<string, unknown>][],
  uploads: [] as Blob[],
  failUpload: false,
}));

vi.mock('./lib', () => ({
  e2eeFlag: () => world.flag,
  myUser: () => 'asha',
  settledLib: () => Promise.resolve(null),
  keysOn: () => Promise.resolve(world.on ? { keysRequest: vi.fn(), space: vi.fn() } : null),
}));

vi.mock('./mykey', () => ({
  myKeys: () => Promise.resolve({ state: { state: world.switchOn ? 'on' : 'off' }, keys: [], current: world.switchOn ? V6_PUBLIC : null }),
  forgetMyKeys: () => undefined,
}));

vi.mock('./recipients', () => ({
  recipientKeys: (_lib: unknown, addresses: readonly string[]) => Promise.resolve(new Map(addresses.map((address) => [address, world.keys.get(address) ?? null]))),
}));

const RAW = 'From: asha@example.net\r\nTo: ben@example.net\r\nSubject: Plan\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nMeet at ten.\r\n';

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    session: {
      value: {
        capabilities: {},
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc' },
        accounts: {
          acc: { name: 'asha@example.net', isPersonal: true, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
          team: { name: 'team@example.net', isPersonal: false, isReadOnly: false, accountCapabilities: { 'urn:ietf:params:jmap:mail': {} } },
        },
      },
    },
    jmap: (calls: readonly [string, Record<string, unknown>][]) => {
      const [name, args] = calls[0]!;
      world.calls.push([name, args]);
      if (name === 'Email/get') return Promise.resolve([{ list: [{ id: 'd1', blobId: 'raw-1', mailboxIds: { drafts: true } }] }]);
      if (name === 'Email/import') return Promise.resolve([{ created: { e2ee: { id: 'd2' } } }]);
      return Promise.resolve([{ destroyed: ['d1'] }]);
    },
    download: () => Promise.resolve(new Blob([RAW])),
    upload: (_account: string, blob: Blob) => {
      if (world.failUpload) return Promise.reject(new Error('offline'));
      world.uploads.push(blob);
      return Promise.resolve({ accountId: 'acc', blobId: 'up-1', type: blob.type, size: blob.size });
    },
  }),
}));

const { planFor } = await import('./send');
const { sealForSend } = await import('./hooks');
const { readPrivateKeys } = await import('./pgp');
const { decryptEntity } = await import('./open');

const to = (...emails: string[]) => emails.map((email) => ({ email }));
const BEN = { address: 'ben@example.net', user: 'ben', fp: 'b'.repeat(40), publicKey: V4_PUBLIC };

beforeEach(() => {
  world.flag = true;
  world.on = true;
  world.switchOn = true;
  world.keys = new Map([['ben@example.net', BEN]]);
  world.calls = [];
  world.uploads = [];
  world.failUpload = false;
});

describe('when a message is encrypted before sending', () => {
  it('everyone has a key: encrypted to them and to the sender', async () => {
    const plan = await planFor('acc', { to: to('Ben@example.net'), cc: [], bcc: [] });
    expect(plan?.people.map((person) => person.user)).toEqual(['ben']);
    expect(plan?.keys).toEqual([V4_PUBLIC, V6_PUBLIC]);
  });

  it('not with a Bcc, a recipient without a key, a shared mailbox, the switch off or a locked device', async () => {
    expect(await planFor('acc', { to: to('ben@example.net'), cc: [], bcc: to('cy@example.net') })).toBeNull();
    expect(await planFor('acc', { to: to('ben@example.net'), cc: to('someone@example.com'), bcc: [] })).toBeNull();
    expect(await planFor('team', { to: to('ben@example.net'), cc: [], bcc: [] })).toBeNull();
    world.switchOn = false;
    expect(await planFor('acc', { to: to('ben@example.net'), cc: [], bcc: [] })).toBeNull();
    world.switchOn = true;
    world.on = false;
    expect(await planFor('acc', { to: to('ben@example.net'), cc: [], bcc: [] })).toBeNull();
  });
});

describe('sealForSend', () => {
  it('replaces the draft with an encrypted copy and deletes the readable one', async () => {
    const id = await sealForSend('acc', 'd1', { to: to('ben@example.net'), cc: [], bcc: [], drafts: 'drafts' });
    expect(id).toBe('d2');
    const imported = world.calls.find(([name]) => name === 'Email/import')?.[1] as { emails: { e2ee: Record<string, unknown> } };
    expect(imported.emails.e2ee).toEqual({ blobId: 'up-1', mailboxIds: { drafts: true }, keywords: { $draft: true, $seen: true } });
    expect(world.calls.find(([name]) => name === 'Email/set')?.[1]).toEqual({ accountId: 'acc', destroy: ['d1'] });

    const sent = new Uint8Array(await world.uploads[0]!.arrayBuffer());
    const outside = await PostalMime.parse(sent, { attachmentEncoding: 'utf8' });
    expect(outside.subject).toBe('Plan');
    expect(new TextDecoder().decode(sent)).not.toContain('Meet at ten');
    const part = outside.attachments.find((item) => item.mimeType === 'application/octet-stream')!;
    const opened = await decryptEntity(new TextEncoder().encode(part.content as string), await readPrivateKeys([V6_PRIVATE]));
    expect(opened.text?.trim()).toBe('Meet at ten.');
  });

  it("goes as it is when it isn't for encrypting, and with the flag off", async () => {
    world.keys.clear();
    expect(await sealForSend('acc', 'd1', { to: to('ben@example.net'), cc: [], bcc: [], drafts: 'drafts' })).toBe('d1');
    world.flag = false;
    world.keys = new Map([['ben@example.net', BEN]]);
    expect(await sealForSend('acc', 'd1', { to: to('ben@example.net'), cc: [], bcc: [], drafts: 'drafts' })).toBe('d1');
    expect(world.calls).toEqual([]);
  });

  it("stops the send when it should be encrypted and can't be, keeping the draft", async () => {
    world.failUpload = true;
    await expect(sealForSend('acc', 'd1', { to: to('ben@example.net'), cc: [], bcc: [], drafts: 'drafts' })).rejects.toThrow();
    expect(world.calls.some(([name]) => name === 'Email/set' || name === 'Email/import')).toBe(false);
  });
});
