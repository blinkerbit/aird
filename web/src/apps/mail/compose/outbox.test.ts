import { beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import { flushPending, newMessageId, pendingSends, queueSend, type PendingSend } from './outbox';

// The engine as far as the outbox needs it: online or not, the drafts the
// server has (with their Message-IDs), and the submissions sent.
const fake = vi.hoisted(() => ({ online: true, pending: 0, drafts: [] as { id: string; messageId: string[] }[], changes: [] as Record<string, unknown>[], toasts: [] as { message: string; tone?: string }[] }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    status: {
      get value() {
        return { online: fake.online, pending: fake.pending };
      },
    },
    jmap: () => Promise.resolve([{}, { list: fake.drafts }]),
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      return { done: Promise.resolve({ created: { send: 'sub1' } }), undo: () => Promise.resolve() };
    },
  }),
}));
vi.mock('@kit/toast', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: (note: { message: string; tone?: string }) => {
    fake.toasts.push(note);
  },
}));

const waiting = (fields: Partial<PendingSend>): PendingSend => ({
  key: 'k1',
  account: 'a1',
  identityId: 'i1',
  messageId: 'm1@x.example',
  boxes: { drafts: 'drafts', sent: 'sent' },
  label: 'Send',
  subject: 'Plans',
  from: { email: 'me@x.example' },
  to: [{ email: 'ben@y.example' }],
  cc: [],
  bcc: [],
  sendAt: null,
  serverHold: 3600,
  misses: 0,
  ...fields,
});

beforeEach(() => {
  fake.online = true;
  fake.pending = 0;
  fake.drafts = [];
  fake.changes.length = 0;
  fake.toasts.length = 0;
  pendingSends.value = [];
});

describe('sending without a connection', () => {
  it('waits for the connection, then sends the saved draft found by its Message-ID, once', async () => {
    queueSend(waiting({}));
    queueSend(waiting({ subject: 'Plans, again' }));
    expect(pendingSends.value.map((item) => item.subject)).toEqual(['Plans, again']);
    fake.online = false;
    await flushPending();
    expect(fake.changes).toEqual([]);

    fake.online = true;
    fake.drafts = [{ id: 'old', messageId: ['other@x.example'] }, { id: 'e9', messageId: ['m1@x.example'] }];
    await flushPending();
    expect(fake.changes).toEqual([
      expect.objectContaining({
        type: 'EmailSubmission',
        create: { send: { identityId: 'i1', emailId: 'e9', envelope: { mailFrom: { email: 'me@x.example', parameters: null }, rcptTo: [{ email: 'ben@y.example', parameters: null }] } } },
        args: { onSuccessUpdateEmail: { '#send': { 'keywords/$draft': null, 'mailboxIds/drafts': null, 'mailboxIds/sent': true } } },
      }),
    ]);
    expect(pendingSends.value).toEqual([]);
    expect(fake.toasts).toEqual([{ message: t('mail.outbox.sent', { subject: 'Plans, again' }), tone: 'success' }]);
    await flushPending();
    expect(fake.changes).toHaveLength(1);
  });

  it('looks again while the save is on its way, and gives up with a note after six looks', async () => {
    queueSend(waiting({}));
    for (let look = 1; look <= 5; look += 1) await flushPending();
    expect(pendingSends.value[0]?.misses).toBe(5);
    // Saves still waiting to go: keep looking.
    fake.pending = 1;
    await flushPending();
    expect(pendingSends.value[0]?.misses).toBe(6);
    fake.pending = 0;
    await flushPending();
    expect(pendingSends.value).toEqual([]);
    expect(fake.toasts).toEqual([{ message: t('mail.outbox.lost', { subject: 'Plans' }), tone: 'error' }]);
    expect(fake.changes).toEqual([]);
  });

  it('gives a draft sent offline a Message-ID on the sender’s domain', () => {
    expect(newMessageId('ana@x.example')).toMatch(/^[\da-f-]{36}@x\.example$/);
    expect(newMessageId('')).toMatch(/@aird\.invalid$/);
  });
});
