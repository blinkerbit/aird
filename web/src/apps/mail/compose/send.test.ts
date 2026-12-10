import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Draft } from './model';
import { DraftSaver, cancelScheduled, envelopeOf, followUp, sendDraft, sendSavedNow, type Boxes } from './send';

// The engine as far as saving and sending need it: the changes sent to it,
// each answered at once (created records get ids id1, id2, …), or refused
// while `failing` is set. While `holding` is set, a submission held for undo
// (holdMs) waits in the outbox until it's undone (which fails it, as the
// engine does).
const fake = vi.hoisted(() => ({ changes: [] as Record<string, unknown>[], next: 0, failing: false, holding: false, undone: [] as Record<string, unknown>[], http: [] as unknown[][] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    status: { value: { online: true, pending: 0 } },
    jmap: () => Promise.resolve([{ list: [{ id: 'e1', from: [{ name: 'Me', email: 'me@x.example' }], to: [{ email: 'ana@y.example' }], cc: [], bcc: null }] }]),
    http: {
      post: (url: string, body: { kind: string }) => {
        fake.http.push(['post', url, body]);
        return Promise.resolve({ id: 't1', kind: body.kind });
      },
      del: (url: string) => {
        fake.http.push(['del', url]);
        return Promise.resolve(null);
      },
    },
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      const created: Record<string, string> = {};
      for (const key of Object.keys(request.create ?? {})) {
        fake.next += 1;
        created[key] = `id${fake.next}`;
      }
      if (fake.holding && request.holdMs && request.type === 'EmailSubmission') {
        const control: { fail?: (error: Error) => void } = {};
        const done = new Promise((_resolve, reject) => {
          control.fail = reject;
        });
        done.catch(() => undefined);
        return {
          done,
          undo: () => {
            fake.undone.push(request);
            control.fail?.(new Error('aborted'));
            return Promise.resolve();
          },
        };
      }
      const done = fake.failing ? Promise.reject(new Error('offline')) : Promise.resolve({ created });
      return { done, undo: () => Promise.resolve() };
    },
  }),
}));

const BOXES: Boxes = { drafts: 'drafts', sent: 'sent' };

const draft = (subject: string): Draft => ({
  from: { email: 'me@x.example' },
  sender: null,
  to: [{ email: 'ana@y.example' }],
  cc: [],
  bcc: [{ email: 'bo@z.example' }],
  replyTo: [],
  subject,
  html: null,
  text: 'Hello',
  attachments: [],
  inReplyTo: [],
  references: [],
  receipt: false,
  priority: 'normal',
});

beforeEach(() => {
  fake.changes.length = 0;
  fake.undone.length = 0;
  fake.http.length = 0;
  fake.next = 0;
  fake.failing = false;
  fake.holding = false;
});

/** What each change did: created a draft (its subject) or destroyed one. */
const saves = () =>
  fake.changes.map((change) => {
    const create = change.create as { draft?: { subject: string } } | undefined;
    return create?.draft ? ['create', create.draft.subject] : ['destroy', ...(change.destroy as string[])];
  });

describe('DraftSaver', () => {
  it('replaces the draft it started from, then each version with the next', async () => {
    const saver = new DraftSaver('a1', BOXES, 'old');
    expect(saver.id).toBe('old');
    expect(await saver.settled()).toBe('old');
    expect(await saver.save(draft('One'), 'Save')).toBe('id1');
    expect(saver.id).toBe('id1');
    expect(fake.changes[0]).toMatchObject({ source: 'jmap', account: 'a1', type: 'Email', label: 'Save', create: { draft: { mailboxIds: { drafts: true }, keywords: { $draft: true, $seen: true } } } });

    // Saved twice in a row: only the newer version is written.
    const skipped = saver.save(draft('Two'), 'Save');
    const latest = saver.save(draft('Three'), 'Save');
    expect(await skipped).toBe('id1');
    expect(await latest).toBe('id2');
    expect(await saver.settled()).toBe('id2');
    expect(saves()).toEqual([
      ['create', 'One'],
      ['destroy', 'old'],
      ['create', 'Three'],
      ['destroy', 'id1'],
    ]);

    // Discarding is held a few seconds for Undo; asking twice throws it away once.
    const changesBefore = fake.changes.length;
    await Promise.all([saver.discard('Discard'), saver.discard('Discard')]);
    await saver.discard('Discard');
    expect(saver.id).toBeNull();
    expect(fake.changes.length - changesBefore).toBe(1);
    expect(fake.changes.at(-1)).toMatchObject({ destroy: ['id2'], label: 'Discard', holdMs: 6000 });
  });

  it('starts a new draft when there was none', async () => {
    const saver = new DraftSaver('a1', BOXES, null);
    expect(await saver.settled()).toBeNull();
    expect(await saver.discard('Discard')).toBeNull();
    expect(await saver.save(draft('New'), 'Save')).toBe('id1');
    expect(saves()).toEqual([['create', 'New']]);
  });

  it('goes on from the last saved version after a failed save', async () => {
    const saver = new DraftSaver('a1', BOXES, 'old');
    expect(await saver.save(draft('One'), 'Save')).toBe('id1');
    fake.failing = true;
    await expect(saver.save(draft('Two'), 'Save')).rejects.toThrow('offline');
    expect(await saver.settled()).toBe('id1');
    fake.failing = false;
    expect(await saver.save(draft('Three'), 'Save')).toBe('id3');
    expect(saves()).toEqual([
      ['create', 'One'],
      ['destroy', 'old'],
      ['create', 'Two'],
      ['create', 'Three'],
      ['destroy', 'id1'],
    ]);
  });
});

describe('sendDraft', () => {
  const send = async (fields: { undoSeconds: number; serverHold: number; sendAt: number | null }) => {
    const sent = await sendDraft({ account: 'a1', identityId: 'id0', emailId: 'e1', draft: draft('Hi'), boxes: BOXES, label: 'Send', ...fields });
    expect(sent.timer).toBeNull();
    await sent.done;
    return fake.changes.at(-1);
  };

  it('asks the server to hold the message for the undo seconds', async () => {
    expect(await send({ undoSeconds: 5, serverHold: 3600, sendAt: null })).toEqual({
      source: 'jmap',
      account: 'a1',
      type: 'EmailSubmission',
      create: {
        send: {
          identityId: 'id0',
          emailId: 'e1',
          envelope: {
            mailFrom: { email: 'me@x.example', parameters: { HOLDFOR: '5' } },
            rcptTo: [
              { email: 'ana@y.example', parameters: null },
              { email: 'bo@z.example', parameters: null },
            ],
          },
        },
      },
      args: { onSuccessUpdateEmail: { '#send': { 'keywords/$draft': null, 'mailboxIds/drafts': null, 'mailboxIds/sent': true } } },
      label: 'Send',
    });
  });

  it('asks the server to hold the message until a later time', async () => {
    const sendAt = Date.now() + 3_600_000;
    const until = new Date(Math.ceil(sendAt / 1000) * 1000).toISOString().replace('.000Z', 'Z');
    expect(await send({ undoSeconds: 5, serverHold: 7 * 24 * 3600, sendAt })).toMatchObject({ create: { send: { envelope: { mailFrom: { parameters: { HOLDUNTIL: until } } } } } });
  });

  it('holds it here when the server cannot, and sends at once without undo', async () => {
    const held = await send({ undoSeconds: 5, serverHold: 0, sendAt: null });
    expect(held).toMatchObject({ create: { send: { envelope: { mailFrom: { parameters: null } } } }, holdMs: 5000 });
    const now = await send({ undoSeconds: 0, serverHold: 3600, sendAt: Date.now() + 10_000 });
    expect(now).toMatchObject({ create: { send: { envelope: { mailFrom: { parameters: null } } } } });
    expect(now).not.toHaveProperty('holdMs');
  });
});

describe('taking a message back', () => {
  const sent = (serverHold: number) => sendDraft({ account: 'a1', identityId: 'id0', emailId: 'e1', draft: draft('Hi'), boxes: BOXES, label: 'Send', undoSeconds: 10, serverHold, sendAt: null });

  it('cancels the submission the server holds and puts the message back in Drafts', async () => {
    const message = await sent(3600);
    await message.done;
    await message.undo();
    expect(fake.changes.slice(1)).toEqual([
      { source: 'jmap', account: 'a1', type: 'EmailSubmission', update: { id1: { undoStatus: 'canceled' } }, label: 'Send' },
      { source: 'jmap', account: 'a1', type: 'Email', update: { e1: { 'mailboxIds/drafts': true, 'mailboxIds/sent': null, 'keywords/$draft': true } }, label: 'Send' },
    ]);
  });

  it('takes it out of the outbox when it is held here, and it never leaves Drafts', async () => {
    fake.holding = true;
    const message = await sent(0);
    expect(fake.changes[0]).toMatchObject({ type: 'EmailSubmission', holdMs: 10_000 });
    await message.undo();
    expect(fake.undone).toHaveLength(1);
    expect(fake.changes).toHaveLength(1);
  });

  it('sends at once on "Send now": the held one is canceled, a new one goes without the hold', async () => {
    const message = await sent(3600);
    await message.done;
    expect(await message.sendNow()).toBe(true);
    expect(fake.changes.slice(1).map((change) => [change.type, change.update ?? (change.create as { send: { envelope: { mailFrom: unknown } } }).send.envelope.mailFrom])).toEqual([
      ['EmailSubmission', { id1: { undoStatus: 'canceled' } }],
      ['EmailSubmission', { email: 'me@x.example', parameters: null }],
    ]);
    // Once is enough.
    expect(await message.sendNow()).toBe(false);
  });
});

describe('the envelope', () => {
  it('asks for delivery reports and verified TLS, and sends from a +tag', () => {
    expect(envelopeOf(draft('Hi'), { from: 'me+shop@x.example', hold: { HOLDFOR: '10' }, dsn: true, requireTls: true })).toEqual({
      mailFrom: { email: 'me+shop@x.example', parameters: { HOLDFOR: '10', RET: 'HDRS', REQUIRETLS: null } },
      rcptTo: [
        { email: 'ana@y.example', parameters: { NOTIFY: 'SUCCESS,FAILURE,DELAY' } },
        { email: 'bo@z.example', parameters: { NOTIFY: 'SUCCESS,FAILURE,DELAY' } },
      ],
    });
    expect(envelopeOf(draft('Hi'), { hold: null })).toEqual({
      mailFrom: { email: 'me@x.example', parameters: null },
      rcptTo: [
        { email: 'ana@y.example', parameters: null },
        { email: 'bo@z.example', parameters: null },
      ],
    });
  });

  it('files the sent copy where asked, as it leaves Drafts', async () => {
    const message = await sendDraft({ account: 'a1', identityId: 'id0', emailId: 'e1', draft: draft('Hi'), boxes: BOXES, label: 'Send', undoSeconds: 10, serverHold: 3600, sendAt: null, file: { 'mailboxIds/clients': true, 'keywords/$label_work': true } });
    await message.done;
    expect(fake.changes[0]?.args).toEqual({ onSuccessUpdateEmail: { '#send': { 'keywords/$draft': null, 'mailboxIds/drafts': null, 'mailboxIds/sent': true, 'mailboxIds/clients': true, 'keywords/$label_work': true } } });
  });
});

describe('later, and reminders', () => {
  const iso = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

  it('keeps mail for later than the server holds in Aird’s queue; Undo takes it off', async () => {
    const sendAt = Date.now() + 9 * 24 * 3_600_000;
    const later = await sendDraft({ account: 'a1', identityId: 'i1', emailId: 'e1', draft: draft('Hi'), boxes: BOXES, label: 'Send', undoSeconds: 10, serverHold: 7 * 24 * 3600, sendAt });
    expect(fake.changes).toEqual([]);
    expect(later.timer).toMatchObject({ id: 't1' });
    expect(fake.http).toEqual([
      ['post', '/api/timers', { kind: 'mail.send_later', dueAt: iso(sendAt), key: 'mail.send_later:a1:e1', payload: { accountId: 'a1', emailId: 'e1', identityId: 'i1', sendAt: iso(sendAt), draftsMailboxId: 'drafts', sentMailboxId: 'sent' } }],
    ]);
    await later.undo();
    expect(fake.http.at(-1)).toEqual(['del', '/api/timers/t1']);
  });

  it('sets a reminder for when nobody has answered', async () => {
    const due = Date.now() + 3 * 86_400_000;
    await followUp('a1', 'e1', due);
    expect(fake.http).toHaveLength(1);
    expect(fake.http[0]?.slice(0, 2)).toEqual(['post', '/api/timers']);
    expect(fake.http[0]?.[2]).toMatchObject({ kind: 'mail.follow_up', dueAt: iso(due), key: 'mail.follow_up:a1:e1', payload: { accountId: 'a1', emailId: 'e1' } });
  });
});

describe('Scheduled', () => {
  it('sends a scheduled message now: no hold, filed in Sent once it goes', async () => {
    const sent = await sendSavedNow('a1', 'e1', 'i1', BOXES, 'Send');
    await sent.done;
    expect(fake.changes).toEqual([
      expect.objectContaining({
        type: 'EmailSubmission',
        create: { send: { identityId: 'i1', emailId: 'e1', envelope: { mailFrom: { email: 'me@x.example', parameters: null }, rcptTo: [{ email: 'ana@y.example', parameters: null }] } } },
        args: { onSuccessUpdateEmail: { '#send': { 'keywords/$draft': null, 'mailboxIds/drafts': null, 'mailboxIds/sent': true } } },
      }),
    ]);
    expect(fake.changes[0]).not.toHaveProperty('holdMs');
  });

  it('cancels a scheduled send: the server stops it, or Aird’s queue drops it, and it goes back to Drafts', async () => {
    await cancelScheduled('a1', 'e1', BOXES, 'sub1', null, 'Cancel');
    expect(fake.changes).toEqual([
      { source: 'jmap', account: 'a1', type: 'EmailSubmission', update: { sub1: { undoStatus: 'canceled' } }, label: 'Cancel' },
      { source: 'jmap', account: 'a1', type: 'Email', update: { e1: { 'mailboxIds/drafts': true, 'mailboxIds/sent': null, 'keywords/$draft': true } }, label: 'Cancel' },
    ]);
    await cancelScheduled('a1', 'e2', BOXES, null, 't9', 'Cancel');
    expect(fake.http).toEqual([['del', '/api/timers/t9']]);
    expect(fake.changes).toHaveLength(2);
  });
});
