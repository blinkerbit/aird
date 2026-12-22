// The `mail` migration. "Also encrypt existing mail" runs only when asked:
// each readable message is encrypted, imported with the same folders, flags
// and date, and the readable copy deleted; encrypted mail, drafts and snoozed
// mail are left alone; progress is saved after each batch. Sent copies since
// the switch went on are encrypted for everyone with it on, except those
// still in their undo window; follow-up reminders move to the new id.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PostalMime from 'postal-mime';
import { V6_PRIVATE, V6_PUBLIC } from './fixtures.testdata';

interface World {
  state: unknown;
  emails: Record<string, unknown>[];
  calls: [string, Record<string, unknown>][];
  uploads: Blob[];
  sentBox: string | null;
  timers: unknown[];
  http: unknown[][];
}
const world = vi.hoisted((): World => ({ state: null, emails: [], calls: [], uploads: [], sentBox: null, timers: [], http: [] }));

vi.mock('./lib', () => ({
  e2eeFlag: () => true,
  keysOn: () => Promise.resolve({ keysRequest: () => Promise.resolve(world.state) }),
}));

vi.mock('../data/accounts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSession: () => Promise.resolve(),
  mailAccounts: () => [{ id: 'acc', isPrimary: true, isPersonal: true }],
}));

function matches(email: Record<string, unknown>, filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return true;
  const boxes = (email['mailboxIds'] ?? {}) as Record<string, boolean>;
  return !!boxes[String(filter['inMailbox'])] && Date.parse(String(email['receivedAt'])) > Date.parse(String(filter['after']));
}

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    session: { value: null },
    jmap: (calls: readonly [string, Record<string, unknown>][]) => {
      const [name, args] = calls[0]!;
      world.calls.push([name, args]);
      if (name === 'Mailbox/query') return Promise.resolve([{ ids: world.sentBox ? [world.sentBox] : [] }]);
      if (name === 'Email/query') {
        const position = Number(args['position']);
        const found = world.emails.filter((email) => matches(email, args['filter'] as Record<string, unknown> | undefined));
        return Promise.resolve([{ total: found.length }, { list: found.slice(position, position + 50) }]);
      }
      if (name === 'Email/import') return Promise.resolve([{ created: { m: { id: `new-${world.uploads.length}` } } }]);
      // A destroyed message's place is taken by its encrypted copy.
      for (const id of (args['destroy'] as string[] | undefined) ?? []) {
        const at = world.emails.findIndex((email) => email['id'] === id);
        if (at >= 0) world.emails[at] = { ...world.emails[at], id: `${id}-sealed`, attachments: [{ type: 'application/pgp-encrypted' }] };
      }
      return Promise.resolve([{}]);
    },
    download: () => Promise.resolve(new Blob(['From: x@example.com\r\nSubject: Old\r\nContent-Type: text/plain\r\n\r\nOld news\r\n'])),
    upload: (_account: string, blob: Blob) => {
      world.uploads.push(blob);
      return Promise.resolve({ accountId: 'acc', blobId: `up-${world.uploads.length}`, type: blob.type, size: blob.size });
    },
    http: {
      get: (path: string, options: unknown) => (world.http.push(['GET', path, options]), Promise.resolve({ items: world.timers })),
      post: (path: string, body: unknown) => (world.http.push(['POST', path, body]), Promise.resolve({ id: 't-new' })),
      del: (path: string) => (world.http.push(['DELETE', path]), Promise.resolve(null)),
    },
  }),
}));

const { default: migrateMail, skip } = await import('./migrate');
const { waitingSent } = await import('./reseal');
const { decryptEntity } = await import('./open');
const { readPrivateKeys } = await import('./pgp');

const KEY = { fp: 'f'.repeat(64), algo: 'curve25519-v6', publicKey: V6_PUBLIC, sealed: 'x', created: 1, used: true };
const PLAIN = { id: 'p1', blobId: 'b1', size: 100, receivedAt: '2025-01-02T03:04:05Z', mailboxIds: { inbox: true }, keywords: { $seen: true, $flagged: true }, attachments: [] };
const ON_AT = Date.parse('2025-06-01T00:00:00Z');
const sentCopy = (id: string, receivedAt: string) => ({ ...PLAIN, id, receivedAt, mailboxIds: { sent: true }, keywords: { $seen: true } });

function ctx(saved: Record<string, unknown> | null = null) {
  const notes: unknown[] = [];
  return { notes, signal: new AbortController().signal, saved, progress: (done: number, total: number | null, note?: unknown) => (notes.push({ done, total, note }), Promise.resolve()) };
}

const imported = () => world.calls.filter(([name]) => name === 'Email/import');
const destroyed = () => world.calls.filter(([name]) => name === 'Email/set').map(([, args]) => args['destroy']);

beforeEach(() => {
  world.state = { state: 'on', existing: true, fp: KEY.fp, keys: [KEY], onAt: ON_AT };
  world.calls = [];
  world.uploads = [];
  world.sentBox = null;
  world.timers = [];
  world.http = [];
  waitingSent.clear();
  world.emails = [
    PLAIN,
    { id: 's1', blobId: 'b2', attachments: [{ type: 'application/pgp-encrypted' }], keywords: {} },
    { id: 'd1', blobId: 'b3', attachments: [], keywords: { $draft: true } },
    { id: 'z1', blobId: 'b4', attachments: [], keywords: { $snoozed: true } },
  ];
});

describe('encrypting existing mail', () => {
  it('skips encrypted mail, drafts, snoozed and huge messages', () => {
    expect(skip(PLAIN)).toBe(false);
    for (const email of world.emails.slice(1)) expect(skip(email as never)).toBe(true);
    expect(skip({ ...PLAIN, size: 40 * 1024 * 1024 })).toBe(true);
  });

  it('does nothing with the switch off', async () => {
    world.state = { state: 'off', existing: true, fp: '', keys: [KEY], onAt: null };
    await migrateMail(ctx());
    expect(world.calls).toEqual([]);
  });

  it('re-imports each readable message encrypted, then deletes the readable copy', async () => {
    const run = ctx();
    await migrateMail(run);
    expect(imported()).toHaveLength(1);
    expect((imported()[0]![1]['emails'] as Record<string, unknown>)['m']).toEqual({ blobId: 'up-1', mailboxIds: { inbox: true }, keywords: { $seen: true, $flagged: true }, receivedAt: PLAIN.receivedAt });
    expect(destroyed()).toEqual([['p1']]);
    // The second pass finds nothing left; then it's noted as done (no Sent folder here).
    const base = { full: false, sentSince: null };
    expect(run.notes).toEqual([
      { done: 1, total: 4, note: { ...base, pass: 0, position: 4, done: 1 } },
      { done: 1, total: 4, note: { ...base, pass: 1, position: 4, done: 1 } },
      { done: 1, total: null, note: { ...base, full: true, pass: 1, position: 4, done: 1 } },
    ]);

    const parsed = await PostalMime.parse(new Uint8Array(await world.uploads[0]!.arrayBuffer()), { attachmentEncoding: 'utf8' });
    expect(parsed.subject).toBe('Old');
    const part = parsed.attachments.find((item) => item.mimeType === 'application/octet-stream')!;
    const opened = await decryptEntity(new TextEncoder().encode(part.content as string), await readPrivateKeys([V6_PRIVATE]));
    expect(opened.text?.trim()).toBe('Old news');
  });

  it('goes on from where it stopped, and not again once done', async () => {
    world.emails = [...world.emails, ...Array.from({ length: 60 }, (_, i) => ({ ...PLAIN, id: `q${i}` }))];
    const run = ctx({ pass: 2, position: 50, done: 7 });
    await migrateMail(run);
    expect(world.calls.find(([name]) => name === 'Email/query')?.[1]['position']).toBe(50);
    // The last pass still found work, so passes ran out: done all the same.
    expect(run.notes.at(-1)).toEqual({ done: 21, total: null, note: { full: true, pass: 3, position: 0, done: 21, sentSince: null } });

    world.calls = [];
    await migrateMail(ctx({ full: true, pass: 2, position: 64, done: 21 }));
    expect(world.calls.filter(([name]) => name === 'Email/query')).toEqual([]);
  });
});

describe('Sent copies', () => {
  beforeEach(() => {
    world.state = { state: 'on', existing: false, fp: KEY.fp, keys: [KEY], onAt: ON_AT };
    world.sentBox = 'sent';
  });

  it('encrypts readable Sent mail since the switch went on, leaving what may still be undone', async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    world.emails = [
      PLAIN,
      sentCopy('before', '2025-05-01T00:00:00Z'),
      sentCopy('after', '2025-07-01T00:00:00Z'),
      sentCopy('waiting', '2025-08-01T00:00:00Z'),
      sentCopy('now', recent),
    ];
    waitingSent.add('waiting');
    world.timers = [
      { id: 't1', kind: 'mail.follow_up', state: 'pending', dueAt: '2025-07-04T00:00:00Z', payload: { accountId: 'acc', emailId: 'after', since: '2025-07-01T00:00:00Z' } },
      { id: 't2', kind: 'mail.follow_up', state: 'pending', dueAt: '2025-07-04T00:00:00Z', payload: { accountId: 'acc', emailId: 'p1' } },
    ];
    const run = ctx();
    await migrateMail(run);

    expect(destroyed()).toEqual([['after']]);
    const query = world.calls.find(([name]) => name === 'Email/query')![1];
    expect(query['filter']).toEqual({ inMailbox: 'sent', after: '2025-06-01T00:00:00Z' });
    // Its follow-up reminder now points at the encrypted copy.
    expect(world.http.slice(1)).toEqual([
      ['POST', '/api/timers', { kind: 'mail.follow_up', dueAt: '2025-07-04T00:00:00Z', key: 'mail.follow_up:acc:new-1', payload: { accountId: 'acc', emailId: 'new-1', since: '2025-07-01T00:00:00Z' } }],
      ['DELETE', '/api/timers/t1'],
    ]);
    // Next time it starts from the oldest copy it left.
    expect(run.notes).toEqual([{ done: 1, total: null, note: { full: false, pass: 0, position: 0, done: 1, sentSince: Date.parse('2025-08-01T00:00:00Z') - 1000 } }]);
  });

  it('goes on from the last run', async () => {
    world.emails = [sentCopy('old', '2025-07-01T00:00:00Z'), sentCopy('new', '2025-09-01T00:00:00Z')];
    await migrateMail(ctx({ full: false, pass: 0, position: 0, done: 3, sentSince: Date.parse('2025-08-01T00:00:00Z') }));
    expect(destroyed()).toEqual([['new']]);
  });
});
