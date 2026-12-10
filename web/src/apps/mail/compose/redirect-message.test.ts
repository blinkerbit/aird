import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redirect, resentHeaders, rfc5322Date, type RedirectRequest } from './redirect-message';

// The engine as far as a redirect needs it: the raw message, the upload of the
// copy, the import, and the submission (held for undo until `release`).
const fake = vi.hoisted(() => ({ calls: [] as unknown[], changes: [] as Record<string, unknown>[], uploaded: [] as Blob[], undone: 0, holding: false }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    download: () => Promise.resolve(new Blob(['From: ana@y.example\r\nSubject: Invoice\r\n\r\nHello'])),
    upload: (_account: string, blob: Blob) => {
      fake.uploaded.push(blob);
      return Promise.resolve({ blobId: 'up1', type: 'message/rfc822', size: blob.size });
    },
    jmap: (calls: unknown[]) => {
      fake.calls.push(...calls);
      return Promise.resolve([{ created: { copy: { id: 'copy1' } } }]);
    },
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      if (fake.holding && request.holdMs) {
        const control: { fail?: (error: Error) => void } = {};
        const done = new Promise((_resolve, reject) => {
          control.fail = reject;
        });
        done.catch(() => undefined);
        return {
          done,
          undo: () => {
            fake.undone += 1;
            control.fail?.(new Error('aborted'));
            return Promise.resolve();
          },
        };
      }
      return { done: Promise.resolve({ created: request.create ? { send: 'sub1' } : {} }), undo: () => Promise.resolve() };
    },
  }),
}));

const REQUEST: RedirectRequest = {
  account: 'a1',
  identityId: 'i1',
  blobId: 'raw1',
  from: { name: 'Me', email: 'me@x.example' },
  to: [{ email: 'bo@z.example' }],
  cc: [{ name: 'Cy', email: 'cy@z.example' }],
  bcc: [{ email: 'BO@z.example ' }, { email: 'dee@z.example' }],
  drafts: 'drafts',
  undoSeconds: 10,
  serverHold: 3600,
  label: 'Redirect',
};

beforeEach(() => {
  fake.calls.length = 0;
  fake.changes.length = 0;
  fake.uploaded.length = 0;
  fake.undone = 0;
  fake.holding = false;
});

describe('the Resent- lines', () => {
  it('dates them in RFC 5322 form', () => {
    const at = new Date(Date.UTC(2026, 11, 10, 8, 5, 9));
    const date = rfc5322Date(at);
    expect(date).toMatch(/^[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}$/);
    expect(new Date(date).getTime()).toBe(at.getTime());
  });

  it('say who passed it on, to whom, with names quoted or encoded as headers need', () => {
    const at = new Date(Date.UTC(2026, 11, 10, 8, 5, 9));
    const lines = resentHeaders({ name: 'Zoë', email: 'zoe@x.example' }, [{ name: 'Doe, J', email: 'j@y.example' }, { email: 'k@y.example' }], [], at, 'abc').split('\r\n');
    expect(lines).toEqual([`Resent-Date: ${rfc5322Date(at)}`, 'Resent-From: =?UTF-8?B?Wm/Dqw==?= <zoe@x.example>', 'Resent-To: "Doe, J" <j@y.example>, k@y.example', 'Resent-Message-ID: <abc@x.example>', '']);
    expect(resentHeaders({ email: 'me@x.example' }, [], [{ name: 'Cy', email: 'cy@z.example' }], at, 'id')).toContain('\r\nResent-Cc: Cy <cy@z.example>\r\n');
  });
});

describe('redirecting', () => {
  it('sends the message unchanged, with the Resent- lines on top, to the new people only', async () => {
    const sent = await redirect(REQUEST);
    await sent.done;
    const copy = await fake.uploaded[0]?.text();
    expect(copy).toMatch(/^Resent-Date: .+\r\nResent-From: Me <me@x.example>\r\nResent-To: bo@z.example\r\nResent-Cc: Cy <cy@z.example>\r\nResent-Message-ID: <[\w-]+@x.example>\r\nFrom: ana@y.example\r\nSubject: Invoice\r\n\r\nHello$/);
    expect(fake.calls).toEqual([['Email/import', { accountId: 'a1', emails: { copy: { blobId: 'up1', mailboxIds: { drafts: true }, keywords: { $draft: true, $seen: true } } } }]]);
    expect(fake.changes).toEqual([
      {
        source: 'jmap',
        account: 'a1',
        type: 'EmailSubmission',
        create: {
          send: {
            identityId: 'i1',
            emailId: 'copy1',
            envelope: {
              mailFrom: { email: 'me@x.example', parameters: { HOLDFOR: '10' } },
              // Each person once, whatever the case it was written in.
              rcptTo: ['bo@z.example', 'cy@z.example', 'dee@z.example'].map((email) => ({ email, parameters: null })),
            },
          },
        },
        args: { onSuccessDestroyEmail: ['#send'] },
        label: 'Redirect',
      },
    ]);
  });

  it('takes it back: the server stops it, or it never leaves and the copy goes', async () => {
    const held = await redirect(REQUEST);
    await held.done;
    await held.undo();
    expect(fake.changes.at(-1)).toEqual({ source: 'jmap', account: 'a1', type: 'EmailSubmission', update: { sub1: { undoStatus: 'canceled' } }, label: 'Redirect' });

    fake.changes.length = 0;
    fake.holding = true;
    const waiting = await redirect({ ...REQUEST, serverHold: 0 });
    expect(fake.changes[0]).toMatchObject({ holdMs: 10_000 });
    await waiting.undo();
    expect(fake.undone).toBe(1);
    expect(fake.changes.at(-1)).toEqual({ source: 'jmap', account: 'a1', type: 'Email', destroy: ['copy1'], label: 'Redirect' });
  });
});
