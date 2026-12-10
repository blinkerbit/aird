import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Draft } from './model';
import { DraftSaver, sendDraft, type Boxes } from './send';

// The engine as far as saving and sending need it: the changes sent to it,
// each answered at once (created records get ids id1, id2, …), or refused
// while `failing` is set.
const fake = vi.hoisted(() => ({ changes: [] as Record<string, unknown>[], next: 0, failing: false }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      const created: Record<string, string> = {};
      for (const key of Object.keys(request.create ?? {})) {
        fake.next += 1;
        created[key] = `id${fake.next}`;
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
  fake.next = 0;
  fake.failing = false;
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
