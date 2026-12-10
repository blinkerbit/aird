// Sharing, as far as the web app takes part. Mail sent from a shared mailbox
// set to "on behalf of" names me as its Sender (Stalwart then decides whether I
// may). And mailboxes are made only by Aird: a person without one is told so,
// and nothing here tries to make one.
import { render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { CAPABILITIES, stopEngine } from '@engine';
import type { JmapSession } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import { setSetting } from '@shell';
import { onBehalfOf } from '../compose/helpers';
import { emailObject, type Draft } from '../compose/model';
import type { MailAccount } from '../data/accounts';
import manifest from '../manifest';

const me: Me = {
  user: { username: 'ana', displayName: 'Ana Silva', avatarUrl: '', isAdmin: false },
  plugins: {},
  flags: {},
  mail: { primary: 'ana@example.com', shared: [{ address: 'sales@example.com', name: 'Sales' }] },
  uiNext: {},
  build: '',
};
const account = (id: string, isPersonal: boolean): MailAccount => ({ id, name: id, isPersonal, isReadOnly: false, isPrimary: isPersonal, canSubmit: true, maxMailboxDepth: null, maxSizeAttachmentsPerEmail: null, maxDelayedSend: 0 });
const sales = { name: 'Sales', email: 'sales@example.com' };
const draft: Draft = { from: sales, sender: null, to: [{ email: 'cleo@example.org' }], cc: [], bcc: [], replyTo: [], subject: 'Quote', html: null, text: 'Hello', attachments: [], inReplyTo: [], references: [], receipt: false, priority: 'normal' };

describe('Send on behalf of', () => {
  afterEach(async () => {
    await setSetting('mail.send_mode', {});
  });

  it('names me as the Sender of mail from a shared mailbox set to "on behalf of"', async () => {
    await setSetting('mail.send_mode', { shared1: 'behalf' });
    const sender = onBehalfOf(account('shared1', false), sales, me);
    expect(sender).toEqual({ email: 'ana@example.com', name: 'Ana Silva' });
    const object = emailObject({ ...draft, sender }, 'drafts', { $draft: true });
    expect(object.from).toEqual([sales]);
    expect(object.sender).toEqual([{ email: 'ana@example.com', name: 'Ana Silva' }]);
  });

  it('sends as the shared mailbox by default, and never adds a Sender to my own mail', async () => {
    expect(onBehalfOf(account('shared1', false), sales, me)).toBeNull();
    await setSetting('mail.send_mode', { a1: 'behalf', shared1: 'as' });
    expect(onBehalfOf(account('shared1', false), sales, me)).toBeNull();
    expect(onBehalfOf(account('a1', true), { email: 'ana@example.com' }, me)).toBeNull();
    await setSetting('mail.send_mode', { shared1: 'behalf' });
    expect(onBehalfOf(account('shared1', false), { email: 'Ana@Example.com' }, me)).toBeNull();
    expect(onBehalfOf(account('shared1', false), sales, null)).toBeNull();
    expect(emailObject(draft, 'drafts', {})).not.toHaveProperty('sender');
  });
});

describe('Mailboxes are made only by Aird', () => {
  async function mailScreen() {
    const route = manifest.routes.find((entry) => entry.path === '/mail');
    if (!route) throw new Error('no /mail route');
    return (await route.load()).default;
  }

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  });

  afterEach(() => {
    stopEngine();
    vi.restoreAllMocks();
  });

  it("tells a person the gateway has no mailbox for that they don't have one yet", { timeout: 15_000 }, async () => {
    const fake = new FakeJmap();
    // What Aird's gateway answers someone its admin hasn't given a mailbox.
    const answer = { status: 404, body: { type: 'urn:aird:gateway:noMailbox', status: 404, title: 'No mailbox' }, headers: { 'Content-Type': 'application/problem+json' } };
    fake.failNext(answer, answer, answer);
    startTestEngine({ server: fake });
    const Screen = await mailScreen();
    render(<Screen params={{}} query={{}} />);
    expect(await screen.findByText("You don't have a mailbox yet", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText('Ask your admin to set one up for you.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /try again|retry/i })).toBeNull();
  });

  it('says the same for a session without a mail account, and makes nothing', { timeout: 15_000 }, async () => {
    class NoMail extends FakeJmap {
      override session(): JmapSession {
        const base = super.session();
        const keep = ([cap]: [string, unknown]) => cap !== CAPABILITIES.mail && cap !== CAPABILITIES.submission;
        const accounts = Object.fromEntries(Object.entries(base.accounts).map(([id, item]) => [id, { ...item, accountCapabilities: Object.fromEntries(Object.entries(item.accountCapabilities).filter(keep)) }]));
        return { ...base, accounts, primaryAccounts: Object.fromEntries(Object.entries(base.primaryAccounts).filter(keep)) };
      }
    }
    const fake = new NoMail();
    startTestEngine({ server: fake });
    const Screen = await mailScreen();
    render(<Screen params={{}} query={{}} />);
    expect(await screen.findByText("You don't have a mailbox yet", {}, { timeout: 8000 })).toBeTruthy();
    const methods = fake.requests.flatMap((request) => request.methodCalls.map((call) => call[0]));
    expect(methods.filter((method) => method.endsWith('/set'))).toEqual([]);
  });
});
