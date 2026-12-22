// @vitest-environment jsdom
// jsdom, not happy-dom: the copy's body goes through DOMPurify (see reader/sanitize.test.ts).
// Mail as a reference kind, against the in-memory mail server: suggestions
// (search, and recent mail for the sign alone), the read-only copy and its
// attachments, and the peek (own mail, In Trash, deleted, a shared copy).
import { cleanup, fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import { getEngine, stopEngine } from '@engine';
import { startTestEngine } from '@engine/testing';
import { setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { configureRefs, type RefsHttp } from '@lib/refs/config';
import { t } from '@shell';
import { loadSession } from './data/accounts';
import type { MailboxSet } from './data/mailboxes';
import { StalwartJmap } from './data/stalwart.testing';
import { COPY_LIMIT, copyAttachments, mailKind, mailOption, mailShareFiles, mailSnapshot, optionSubtitle, searchMail, sharedParts } from './refs';
import { firstLines, MailPeek } from './refs-views';
import { mailboxSets } from './state/context';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), navigate }));

let fake: StalwartJmap;
let refs: FakeRefs;

const MAILBOXES = [
  { id: 'mb-inbox', name: 'Inbox', role: 'inbox', parentId: null },
  { id: 'mb-trash', name: 'Trash', role: 'trash', parentId: null },
  { id: 'mb-junk', name: 'Junk', role: 'junk', parentId: null },
  { id: 'mb-drafts', name: 'Drafts', role: 'drafts', parentId: null },
];

const email = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  threadId: `t-${id}`,
  mailboxIds: { 'mb-inbox': true },
  keywords: {},
  from: [{ name: 'Ravi Kumar', email: 'ravi@corp.example' }],
  to: [{ name: 'Ana', email: 'ana@aird.example' }],
  subject: `Mail ${id}`,
  receivedAt: '2026-12-01T10:00:00Z',
  preview: 'Hello there',
  ...fields,
});

beforeEach(async () => {
  fake = new StalwartJmap();
  startTestEngine({ server: fake });
  fake.put('Mailbox', MAILBOXES);
  await loadSession();
  mailboxSets.value = new Map([[fake.accountId, { account: fake.accountId, byRole: new Map(MAILBOXES.map((box) => [box.role, box])), byId: new Map(MAILBOXES.map((box) => [box.id, box])) } as unknown as MailboxSet]]);
  refs = setupFakeRefs({ kinds: [mailKind] });
  navigate.mockReset();
});

afterEach(() => {
  cleanup();
  refs.cleanup();
  mailboxSets.value = new Map();
  stopEngine();
});

describe('suggestions', () => {
  it('reads as subject, sender and date; a shared mailbox keeps its account', () => {
    const own = mailOption('a1', 'a1', email('M1'));
    expect(own).toMatchObject({ kind: 'mail', id: 'M1', title: 'Mail M1', icon: 'mail', personal: true });
    expect(own).not.toHaveProperty('accountId');
    expect(mailOption('team', 'a1', email('M2', { subject: '  ' }) as never)).toMatchObject({ accountId: 'team', title: t('mail.list.noSubject') });
    expect(optionSubtitle({ from: [{ email: 'x@y.example' }], receivedAt: 'not a date' })).toBe('x@y.example');
  });

  it('lists recent mail for the sign alone, without Junk, Trash and Drafts, newest first', async () => {
    fake.put('Email', [
      email('M1', { receivedAt: '2026-12-01T10:00:00Z' }),
      email('M2', { receivedAt: '2026-12-03T10:00:00Z' }),
      email('M3', { mailboxIds: { 'mb-trash': true } }),
      email('M4', { mailboxIds: { 'mb-junk': true } }),
      email('M5', { mailboxIds: { 'mb-drafts': true } }),
    ]);
    const found = await searchMail('', 10, new AbortController().signal);
    expect(found.map((option) => option.id)).toEqual(['M2', 'M1']);
  });

  it('searches as Mail does when something is typed', async () => {
    // (The fake server searches words only on their own, not inside other conditions.)
    mailboxSets.value = new Map();
    fake.put('Email', [email('M1', { subject: 'Invoice March' }), email('M2', { subject: 'Lunch' })]);
    const found = await searchMail('invoice', 10, new AbortController().signal);
    expect(found.map((option) => option.title)).toEqual(['Invoice March']);
  });

  it('stops when the search is called off', async () => {
    fake.put('Email', [email('M1')]);
    const abort = new AbortController();
    abort.abort();
    expect(await searchMail('', 10, abort.signal)).toEqual([]);
  });
});

describe('the read-only copy', () => {
  it('keeps who, when, the subject, the cleaned body and the attachments (not inline pictures)', async () => {
    fake.put('Email', [
      email('M1', {
        cc: [{ email: 'mo@else.example' }],
        sentAt: '2026-12-01T09:59:00Z',
        bodyValues: { html: { value: '<p>Hi <img src="https://tracker.example/p.gif"><script>alert(1)</script></p>' }, text: { value: 'Hi' } },
        htmlBody: [{ partId: 'html', type: 'text/html' }],
        textBody: [{ partId: 'text', type: 'text/plain' }],
        attachments: [
          { partId: '3', blobId: 'b-pdf', name: 'plan.pdf', type: 'application/pdf', size: 1000, disposition: 'attachment' },
          { partId: '4', blobId: 'b-logo', name: 'logo.png', type: 'image/png', size: 10, disposition: 'inline', cid: 'logo@x' },
        ],
      }),
    ]);
    const snapshot = await mailSnapshot({ kind: 'mail', id: 'M1', title: 'Mail M1' });
    expect(snapshot).toMatchObject({
      from: [{ name: 'Ravi Kumar', email: 'ravi@corp.example' }],
      to: [{ name: 'Ana', email: 'ana@aird.example' }],
      cc: [{ email: 'mo@else.example' }],
      date: '2026-12-01T09:59:00Z',
      subject: 'Mail M1',
      text: 'Hi',
      attachments: [{ name: 'plan.pdf', size: 1000, type: 'application/pdf' }],
    });
    expect(String(snapshot.html)).not.toContain('<script');
    expect(String(snapshot.html)).not.toContain('tracker.example');
  });

  it('copies each attachment up to 25 MB, one PUT each, and leaves bigger ones with the owner', async () => {
    const small = { blobId: 'b-small', size: 10 };
    // The bytes as Mail downloads them (the test transport can't carry a Blob from the engine).
    const download = vi.spyOn(getEngine(), 'download').mockImplementation((_account, blobId) => Promise.resolve(new Blob([blobId === 'b-small' ? '%PDF-small' : 'x'])));
    fake.put('Email', [
      email('M1', {
        attachments: [
          { partId: '3', blobId: small.blobId, name: 'plan.pdf', type: 'application/pdf', size: small.size, disposition: 'attachment' },
          { partId: '4', blobId: 'b-huge', name: 'video.mp4', type: 'video/mp4', size: COPY_LIMIT + 1, disposition: 'attachment' },
        ],
      }),
    ]);
    const put: { path: string; size: number }[] = [];
    fake.route('PUT', '/api/refs/shares/sh_0123456789abcdef0123/files/0', ({ url, body }) => {
      put.push({ path: url.pathname, size: (body as Blob).size });
      return {};
    });
    expect(await copyAttachments({ kind: 'mail', id: 'M1', title: 'x' }, 'sh_0123456789abcdef0123')).toBe(1);
    expect(put).toEqual([{ path: '/api/refs/shares/sh_0123456789abcdef0123/files/0', size: small.size }]);
    expect(download).toHaveBeenCalledTimes(1);
    // Sent along with the share instead (another section's question): base64, within the request's budget.
    const files = await mailShareFiles({ kind: 'mail', id: 'M1', title: 'x' });
    expect(files).toEqual([{ index: 0, data: btoa('%PDF-small') }]);
  });

  it('lists only real attachments', () => {
    expect(sharedParts({ attachments: [{ blobId: 'a', cid: 'x', disposition: 'inline' }, { blobId: 'b', cid: 'y', disposition: 'attachment' }, { name: 'no blob' }] as never }).map((part) => part.blobId)).toEqual(['b']);
  });
});

const item = (more: Partial<ResolvedRef> = {}): ResolvedRef => ({ kind: 'mail', name: 'mail-m1-ab12', state: 'ok', canOpen: true, title: 'Mail M1', entity: { kind: 'mail.email', id: 'M1' } as never, ...more });

describe('the peek', () => {
  it('shows who sent it, when, the subject and the first lines, with Reply', async () => {
    fake.put('Email', [email('M1', { preview: 'Here are the figures for March. '.repeat(20) })]);
    render(<MailPeek item={item()} onOpenLarge={() => undefined} />);
    expect(await screen.findByText('Ravi Kumar')).toBeTruthy();
    expect(screen.getByText('Mail M1')).toBeTruthy();
    const preview = document.querySelector('.mail-ref-preview')?.textContent ?? '';
    expect(preview.endsWith('…')).toBe(true);
    expect(preview.length).toBeLessThanOrEqual(241);
    expect(screen.queryByText(t('mail.ref.inTrash'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('mail.ref.reply') }));
    expect(navigate).toHaveBeenCalledWith(`/mail?compose=reply%3A${fake.accountId}%3AM1`);
  });

  it('says when it is in Trash, and when it was deleted for good', async () => {
    fake.put('Email', [email('M1', { mailboxIds: { 'mb-trash': true } })]);
    render(<MailPeek item={item()} onOpenLarge={() => undefined} />);
    expect(await screen.findByText(t('mail.ref.inTrash'))).toBeTruthy();
    cleanup();
    render(<MailPeek item={item({ entity: { kind: 'mail.email', id: 'GONE' } as never })} onOpenLarge={() => undefined} />);
    expect(await screen.findByText(t('core.refs.gone.mail'))).toBeTruthy();
  });

  it("shows someone else's mail from the copy they shared, the big attachments greyed out", async () => {
    const snapshot = {
      from: [{ name: 'Ben', email: 'ben@aird.example' }],
      to: [{ email: 'team@aird.example' }],
      date: '2026-12-02T08:00:00Z',
      subject: 'Quarterly numbers',
      html: '<p>Numbers attached.</p>',
      text: 'Numbers attached.',
      attachments: [
        { name: 'q4.xlsx', size: 2048, type: 'application/vnd.ms-excel', stored: true },
        { name: 'raw.zip', size: COPY_LIMIT + 5, type: 'application/zip', ownerOnly: true },
      ],
    };
    const asked: string[] = [];
    const http: RefsHttp = {
      get: <T,>(url: string) => {
        asked.push(url);
        return Promise.resolve({ id: 'sh_1', snapshot } as T);
      },
      post: <T,>() => Promise.resolve({} as T),
      del: <T,>() => Promise.resolve({} as T),
    };
    configureRefs({ http });
    render(<MailPeek item={item({ shareId: 'sh_00000000000000000001', owner: 'Ben', entity: undefined })} onOpenLarge={() => undefined} compact={false} />);
    expect(await screen.findByText('Quarterly numbers')).toBeTruthy();
    expect(asked).toEqual(['/api/refs/shares/sh_00000000000000000001']);
    expect(screen.getByText(t('mail.ref.copyFrom', { name: 'Ben' }))).toBeTruthy();
    const link = screen.getByRole('link', { name: /q4\.xlsx/ });
    expect(link.getAttribute('href')).toBe('/api/refs/shares/sh_00000000000000000001/files/0');
    const big = screen.getByText(/raw\.zip/).closest('li');
    expect(big?.className).toContain('mail-ref-attachment-off');
    expect(big?.getAttribute('title')).toBe(t('mail.ref.ownerOnly'));
    // The body shows in Mail's sandboxed frame.
    expect(document.querySelector('iframe.mail-frame')).toBeTruthy();
  });
});

describe('the first lines', () => {
  it('cut at a word, flattened', () => {
    expect(firstLines('short\n\n text')).toBe('short text');
    expect(firstLines('one two three four five six', 16)).toBe('one two three…');
    // No word end near the limit: cut there.
    expect(firstLines('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcdefghij…');
  });
});

describe('the kind', () => {
  it('goes to the message in Mail', () => {
    expect(mailKind.href(item({ entity: { kind: 'mail.email', id: 'M1', accountId: 'team' } as never }))).toBe('/mail?account=team&email=M1');
    expect(mailKind.href(item({ entity: { kind: 'mail.email', id: 'M1', url: '/mail?email=M1' } as never }))).toBe('/mail?email=M1');
  });
});
