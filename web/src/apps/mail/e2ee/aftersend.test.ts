// Sent copies after a plain send: the `mail` migration is queued again (for
// a tab that closes first); once Undo is over the copy is encrypted to the
// sender's key; nothing happens for an encrypted send, an undone one, a
// scheduled one (only queued), a shared mailbox, or with the switch off.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { V6_PUBLIC } from './fixtures.testdata';

interface World {
  state: unknown;
  migrations: Record<string, unknown>;
  requests: unknown[][];
  email: Record<string, unknown> | null;
  calls: string[];
  moving: { running: boolean; section: string | null };
  personal: boolean;
}
const world = vi.hoisted(
  (): World => ({ state: null, migrations: {}, requests: [], email: null, calls: [], moving: { running: false, section: null }, personal: true }),
);

vi.mock('./lib', () => ({
  e2eeFlag: () => true,
  keysOn: () =>
    Promise.resolve({
      migrationStatus: {
        get value() {
          return world.moving;
        },
      },
      keysRequest: (method: string, path: string, body?: unknown) => {
        world.requests.push([method, path, ...(body === undefined ? [] : [body])]);
        if (path === '/api/keys/migrations') return Promise.resolve({ migrations: world.migrations });
        if (path === '/api/mail/e2ee') return Promise.resolve(world.state);
        return Promise.resolve({});
      },
    }),
}));

vi.mock('../data/accounts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mailAccounts: () => [{ id: 'acc', isPrimary: true, isPersonal: world.personal }],
}));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    session: { value: null },
    jmap: (calls: readonly [string, Record<string, unknown>][]) => {
      const [name] = calls[0]!;
      world.calls.push(name);
      if (name === 'Email/get') return Promise.resolve([{ list: world.email ? [world.email] : [] }]);
      if (name === 'Email/import') return Promise.resolve([{ created: { m: { id: 'sealed' } } }]);
      return Promise.resolve([{}]);
    },
    download: () => Promise.resolve(new Blob(['From: a@example.net\r\nSubject: Hi\r\nContent-Type: text/plain\r\n\r\nHello\r\n'])),
    upload: () => Promise.resolve({ accountId: 'acc', blobId: 'up', type: 'message/rfc822', size: 1 }),
    http: { get: () => Promise.resolve({ items: [] }), post: () => Promise.resolve({}), del: () => Promise.resolve(null) },
  }),
}));

const { encryptSentCopy, queueAgain } = await import('./aftersend');
const { waitingSent } = await import('./reseal');
const { keysOn } = await import('./lib');

const KEY = { fp: 'f'.repeat(64), algo: 'curve25519-v6', publicKey: V6_PUBLIC, sealed: 'x', created: 1, used: true };
const SENT = { id: 'm1', blobId: 'b1', size: 10, receivedAt: '2026-12-20T10:00:00Z', mailboxIds: { sent: true }, keywords: { $seen: true }, attachments: [] };
const PLAIN_SEND = { encrypted: false, scheduled: false, undoMs: 10_000, done: Promise.resolve() };

beforeEach(() => {
  vi.useFakeTimers();
  world.state = { state: 'on', fp: KEY.fp, keys: [KEY], existing: false, onAt: 1 };
  world.migrations = { mail: { state: 'done', progress: { full: true, done: 4 } } };
  world.requests = [];
  world.email = SENT;
  world.calls = [];
  world.moving = { running: false, section: null };
  world.personal = true;
});
afterEach(() => {
  vi.useRealTimers();
});

const puts = () => world.requests.filter(([method]) => method === 'PUT');

describe('encryptSentCopy', () => {
  it('queues the migration, waits out Undo, then encrypts the Sent copy', async () => {
    const running = encryptSentCopy('acc', 'm1', PLAIN_SEND);
    await vi.advanceTimersByTimeAsync(1000);
    expect(puts()).toEqual([['PUT', '/api/keys/migrations/mail', { state: 'todo', progress: { full: true, done: 4 } }]]);
    expect(waitingSent.has('m1')).toBe(true);
    // Still inside Undo plus the margin: untouched.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(world.calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await running;
    expect(world.calls).toEqual(['Email/get', 'Email/import', 'Email/set']);
    expect(waitingSent.has('m1')).toBe(false);
  });

  it('leaves an undone send alone', async () => {
    world.email = { ...SENT, keywords: { $draft: true } };
    const running = encryptSentCopy('acc', 'm1', PLAIN_SEND);
    await vi.advanceTimersByTimeAsync(30_000);
    await running;
    expect(world.calls).toEqual(['Email/get']);
  });

  it('only queues a scheduled send, and does nothing for an encrypted one, a shared mailbox or with the switch off', async () => {
    await encryptSentCopy('acc', 'm1', { ...PLAIN_SEND, scheduled: true });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(puts()).toHaveLength(1);
    expect(world.calls).toEqual([]);

    world.requests = [];
    await encryptSentCopy('acc', 'm1', { ...PLAIN_SEND, encrypted: true });
    world.personal = false;
    await encryptSentCopy('acc', 'm1', PLAIN_SEND);
    world.personal = true;
    world.state = { state: 'off', fp: '', keys: [KEY], existing: false, onAt: null };
    await encryptSentCopy('acc', 'm1', PLAIN_SEND);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(puts()).toEqual([]);
    expect(world.calls).toEqual([]);
  });
});

describe('queueAgain', () => {
  it("doesn't touch a migration that will run anyway, and marks it again after a round going now", async () => {
    const lib = (await keysOn())!;
    world.migrations = { mail: { state: 'todo', progress: null } };
    await queueAgain(lib);
    expect(puts()).toEqual([]);

    world.requests = [];
    world.migrations = {};
    world.moving = { running: true, section: 'chat' };
    const queued = queueAgain(lib);
    await vi.advanceTimersByTimeAsync(6000);
    expect(puts()).toEqual([['PUT', '/api/keys/migrations/mail', { state: 'todo', progress: null }]]);
    // That round reaches Mail and ends by marking it done.
    world.migrations = { mail: { state: 'done', progress: { sentSince: 5 } } };
    world.moving = { running: false, section: null };
    await vi.advanceTimersByTimeAsync(6000);
    await queued;
    expect(puts().at(-1)).toEqual(['PUT', '/api/keys/migrations/mail', { state: 'todo', progress: { sentSince: 5 } }]);
  });
});
