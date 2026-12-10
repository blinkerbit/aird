// The Mail screen against an in-memory JMAP server: the session loads, the
// Inbox lists its mail, and a message opens from the URL a notification links to.
import { render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import manifest from './manifest';

const RIGHTS = { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, mayDelete: true, maySubmit: true };

function folder(id: string, name: string, role: string | null, sortOrder: number, unread = 0) {
  return { id, name, role, parentId: null, sortOrder, totalEmails: 0, unreadEmails: unread, totalThreads: 0, unreadThreads: unread, isSubscribed: true, myRights: RIGHTS };
}

function server(): FakeJmap {
  const fake = new FakeJmap();
  fake.put('Mailbox', [folder('inbox', 'Inbox', 'inbox', 1, 1), folder('drafts', 'Drafts', 'drafts', 2), folder('sent', 'Sent', 'sent', 3), folder('trash', 'Trash', 'trash', 4), folder('work', 'Work', null, 10)]);
  fake.put('Email', [
    {
      id: 'e1',
      threadId: 't1',
      mailboxIds: { inbox: true },
      keywords: {},
      subject: 'Q3 planning',
      from: [{ name: 'Ben Brooks', email: 'ben@example.com' }],
      to: [{ name: 'Ana', email: 'ana@example.com' }],
      receivedAt: '2026-12-01T10:00:00Z',
      sentAt: '2026-12-01T10:00:00Z',
      preview: 'The agenda for Thursday',
      size: 2400,
      hasAttachment: false,
    },
    {
      id: 'e2',
      threadId: 't2',
      mailboxIds: { inbox: true },
      keywords: { $seen: true },
      subject: 'Lunch on Friday',
      from: [{ name: 'Cleo Chen', email: 'cleo@example.com' }],
      to: [{ name: 'Ana', email: 'ana@example.com' }],
      receivedAt: '2026-11-30T12:00:00Z',
      sentAt: '2026-11-30T12:00:00Z',
      preview: 'Are you free?',
      size: 900,
      hasAttachment: false,
    },
  ]);
  fake.put('Thread', [
    { id: 't1', emailIds: ['e1'] },
    { id: 't2', emailIds: ['e2'] },
  ]);
  fake.put('Identity', [{ id: 'i1', name: 'Ana', email: 'ana@example.com', replyTo: null, bcc: null, textSignature: '', htmlSignature: '', mayDelete: false }]);
  return fake;
}

async function mailScreen() {
  const route = manifest.routes.find((entry) => entry.path === '/mail');
  if (!route) throw new Error('no /mail route');
  return (await route.load()).default;
}

// happy-dom has no layout: give the list's scroller and rows real sizes.
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(72);
});

afterEach(() => {
  stopEngine();
  vi.restoreAllMocks();
});

describe('Mail screen', () => {
  it('lists the Inbox from the server', { timeout: 15_000 }, async () => {
    startTestEngine({ server: server() });
    const Screen = await mailScreen();
    render(<Screen params={{}} query={{}} />);
    // FakeJmap can't evaluate someInThreadHaveKeyword (Stalwart can), so here the
    // Pinned section repeats the Inbox's rows: look for at least one of each.
    expect((await screen.findAllByText('Q3 planning', {}, { timeout: 8000 })).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Lunch on Friday').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { level: 1, name: /Inbox/ })).toBeTruthy();
  });

  it('opens the message a notification links to', { timeout: 15_000 }, async () => {
    const fake = server();
    startTestEngine({ server: fake });
    const Screen = await mailScreen();
    render(<Screen params={{}} query={{ account: fake.accountId, email: 'e2' }} />);
    expect(await screen.findByRole('heading', { level: 2, name: 'Lunch on Friday' }, { timeout: 8000 })).toBeTruthy();
  });

  it('offers a retry when the mail session cannot load', { timeout: 15_000 }, async () => {
    const fake = server();
    fake.failNext({ status: 502 }, { status: 502 }, { status: 502 }, { status: 502 }, { status: 502 });
    startTestEngine({ server: fake });
    const Screen = await mailScreen();
    render(<Screen params={{}} query={{}} />);
    expect(await screen.findByRole('button', { name: /try again|retry/i }, { timeout: 8000 })).toBeTruthy();
  });
});
