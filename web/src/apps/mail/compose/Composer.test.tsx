// The composer on screen, against an engine that records what it's asked to
// change: a composer closed untouched leaves nothing behind, plain text is
// the default when the setting says so, drafts are saved (and stay in one
// account when From moves to another), and Send saves the draft then submits
// it with the server holding it for the undo seconds.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSetting, t } from '@shell';
import { toasts } from '@kit/toast';
import { formatSize } from '@lib/files';
import { fakeListKind, setupFakeRefs } from '@kit/ref/testing';
import type { MailAccount } from '../data/accounts';
import { identitiesByAccount } from '../data/identities';
import type { MailboxSet } from '../data/mailboxes';
import { readRoute } from '../state/route';
import { minimised } from '../state/windows';
import { Composer } from './Composer';
import { pendingSends } from './outbox';

// Created records get ids id1, id2, …; Blob/copy copies every blob.
const fake = vi.hoisted(() => ({ changes: [] as Record<string, unknown>[], calls: [] as unknown[][], next: 0, online: true }));
const navigate = vi.hoisted(() => vi.fn());

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEngine: () => ({
    status: {
      get value() {
        return { online: fake.online, pending: 0 };
      },
    },
    session: { value: null },
    sendPresence: () => undefined,
    upload: (_account: string, file: File) => Promise.resolve({ blobId: `blob-${file.name}`, type: file.type, size: file.size }),
    change: (request: Record<string, unknown>) => {
      fake.changes.push(request);
      const created: Record<string, string> = {};
      for (const key of Object.keys(request.create ?? {})) {
        fake.next += 1;
        created[key] = `id${fake.next}`;
      }
      return { id: `c${fake.changes.length}`, queued: Promise.resolve(), done: Promise.resolve({ created }), undo: () => Promise.resolve() };
    },
    jmap: (calls: unknown[][]) => {
      fake.calls.push(...calls);
      const [name, args] = (calls[0] ?? []) as [string, { blobIds?: string[] }];
      if (name === 'Blob/copy') return Promise.resolve([{ copied: Object.fromEntries((args.blobIds ?? []).map((id) => [id, `copied-${id}`])) }]);
      return Promise.resolve([]);
    },
  }),
}));
vi.mock('@shell', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), navigate }));

const account = (id: string, name: string, primary: boolean): MailAccount => ({ id, name, isPersonal: primary, isReadOnly: false, isPrimary: primary, canSubmit: true, maxMailboxDepth: null, maxSizeAttachmentsPerEmail: 50_000_000, maxDelayedSend: 3600 });
const ACCOUNTS = [account('a1', 'Ana', true), account('a2', 'Team', false)];

const folders = (id: string): MailboxSet =>
  ({
    account: id,
    list: [],
    byId: new Map(),
    byRole: new Map(['inbox', 'drafts', 'sent'].map((role) => [role, { id: `${id}-${role}`, role }])),
    tree: [],
    status: 'ready',
    stale: false,
    refresh: () => undefined,
  }) as unknown as MailboxSet;
const SETS = new Map(ACCOUNTS.map((item) => [item.id, folders(item.id)]));

const onClose = vi.fn();

function open(compose = 'new') {
  render(<Composer route={readRoute({ account: 'a1', compose })} accounts={ACCOUNTS} sets={SETS} onClose={onClose} />);
  return screen.getByRole('region', { name: t('mail.compose.newTitle') });
}

/** Wait for the composer to be ready (plain text: its Message box). */
const message = () => screen.findByRole('textbox', { name: t('mail.compose.body') });
const subject = () => screen.getByRole('textbox', { name: t('mail.compose.subject') });

/** Take the composer away as leaving would (its passive cleanups run after paint: flushed here). */
const leave = () => act(() => cleanup());

/** The drafts saved so far: subject, and the HTML and text bodies. */
const saved = () =>
  fake.changes.flatMap((change) => {
    const draft = (change.create as { draft?: { subject: string; bodyValues: Readonly<Record<string, { value: string }>> } } | undefined)?.draft;
    return draft ? [{ account: change.account, subject: draft.subject, html: draft.bodyValues.html?.value ?? null, text: draft.bodyValues.text?.value ?? null }] : [];
  });

afterEach(async () => {
  // A composer saves what it had as it goes: let that land in the test it belongs to.
  leave();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(async () => {
  fake.changes.length = 0;
  fake.calls.length = 0;
  fake.next = 0;
  fake.online = true;
  pendingSends.value = [];
  onClose.mockReset();
  navigate.mockReset();
  toasts.value = [];
  identitiesByAccount.value = new Map([
    ['a1', [{ id: 'i1', name: 'Ana', email: 'ana@one.example', textSignature: '', htmlSignature: '' }]],
    ['a2', [{ id: 'i2', name: 'Team', email: 'team@two.example', textSignature: '', htmlSignature: '' }]],
  ]);
  await setSetting('mail.compose_format', 'plain');
  await setSetting('mail.signature_auto', false);
  await setSetting('mail.undo_send', 10);
  await setSetting('mail.confirm_external', false);
  await setSetting('mail.confirm_send', false);
  await setSetting('mail.company_signature', null);
});

describe('the composer', () => {
  it('opens in plain text when that is the setting, and leaves no draft when closed untouched', async () => {
    open();
    await message();
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.close') }));
    expect(onClose).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.changes).toEqual([]);
  });

  it('saves a draft on close once something is written', async () => {
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Plans' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.close') }));
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(fake.changes).toHaveLength(1));
    expect(fake.changes[0]).toMatchObject({ account: 'a1', type: 'Email', create: { draft: { subject: 'Plans', mailboxIds: { 'a1-drafts': true }, keywords: { $draft: true, $seen: true } } } });
  });

  it('saves 2 s after typing stops, and Discard throws the draft away with Undo', async () => {
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Autosaved' } });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(fake.changes).toEqual([]);
    await waitFor(() => expect(saved()).toEqual([{ account: 'a1', subject: 'Autosaved', html: null, text: '' }]), { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.discard') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(fake.changes.at(-1)).toMatchObject({ account: 'a1', type: 'Email', destroy: ['id1'], holdMs: 6000 });
    const discarded = toasts.value.at(-1);
    expect(discarded?.message).toBe(t('mail.compose.discarded'));
    expect(discarded?.undo).toBeTypeOf('function');
  });

  it('moves the draft when From moves to another account, without touching the other account’s mail', async () => {
    const section = open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Plans' } });
    fireEvent.keyDown(section, { key: 's', ctrlKey: true });
    await waitFor(() => expect(fake.changes).toHaveLength(1));
    expect(fake.changes[0]).toMatchObject({ account: 'a1', create: { draft: { subject: 'Plans' } } });

    fireEvent.change(screen.getByRole('combobox', { name: t('mail.compose.from') }), { target: { value: 'a2|' } });
    await waitFor(() => expect(screen.getByRole<HTMLSelectElement>('combobox', { name: t('mail.compose.from') }).value).toBe('a2|i2'));
    fireEvent.keyDown(section, { key: 's', ctrlKey: true });
    await waitFor(() => expect(fake.changes).toHaveLength(3));
    expect(fake.changes[1]).toMatchObject({ account: 'a2', type: 'Email', create: { draft: { mailboxIds: { 'a2-drafts': true }, from: [{ name: 'Team', email: 'team@two.example' }] } } });
    // The first draft goes from its own account, once the new one is saved.
    expect(fake.changes[2]).toMatchObject({ account: 'a1', type: 'Email', destroy: ['id1'] });
    expect(fake.changes.filter((change) => change.account === 'a2' && change.destroy)).toEqual([]);
  });

  it('sends: saves the draft, then submits it held for the undo seconds, filed in Sent once it goes', async () => {
    open();
    await message();
    fireEvent.input(screen.getByRole('combobox', { name: t('mail.compose.to') }), { target: { value: 'ben@example.com,' } });
    fireEvent.input(subject(), { target: { value: 'Hello' } });
    fireEvent.input(await message(), { target: { value: 'See you on Friday.' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.send'), exact: true } as Parameters<typeof screen.getByRole>[1]));

    await waitFor(() => expect(fake.changes).toHaveLength(2));
    expect(fake.changes[0]).toMatchObject({
      account: 'a1',
      type: 'Email',
      create: { draft: { subject: 'Hello', to: [{ email: 'ben@example.com' }], mailboxIds: { 'a1-drafts': true }, keywords: { $draft: true, $seen: true } } },
    });
    expect(fake.changes[1]).toMatchObject({
      account: 'a1',
      type: 'EmailSubmission',
      create: { send: { identityId: 'i1', emailId: 'id1', envelope: { mailFrom: { email: 'ana@one.example', parameters: { HOLDFOR: '10' } }, rcptTo: [{ email: 'ben@example.com', parameters: null }] } } },
      args: { onSuccessUpdateEmail: { '#send': { 'keywords/$draft': null, 'mailboxIds/a1-drafts': null, 'mailboxIds/a1-sent': true } } },
    });
    expect(onClose).toHaveBeenCalledOnce();

    // Undo: the server stops it, the message goes back to Drafts and opens again.
    const sent = toasts.value.find((item) => item.message === t('mail.compose.sent'));
    expect(sent?.action?.label).toBe(t('mail.compose.sendNow'));
    await sent?.undo?.();
    expect(fake.changes.slice(2)).toMatchObject([
      { type: 'EmailSubmission', update: { id2: { undoStatus: 'canceled' } } },
      { type: 'Email', update: { id1: { 'mailboxIds/a1-drafts': true, 'mailboxIds/a1-sent': null, 'keywords/$draft': true } } },
    ]);
    expect(navigate).toHaveBeenCalledWith(expect.stringContaining('compose=draft%3Aa1%3Aid1'), expect.anything());
    expect(toasts.value.at(-1)?.message).toBe(t('mail.compose.unsent'));
  });

  it('sends references as links, records where they are used once sent, and takes that back on Undo', async () => {
    const refs = setupFakeRefs({ items: [{ kind: 'list', name: 'groceries', state: 'ok', canOpen: true, title: 'Groceries' }] });
    open();
    await message();
    fireEvent.input(screen.getByRole('combobox', { name: t('mail.compose.to') }), { target: { value: 'ben@example.com,' } });
    fireEvent.input(subject(), { target: { value: 'Shopping' } });
    // A draft saved meanwhile keeps the token as written and records nothing.
    fireEvent.input(await message(), { target: { value: 'Can you get $$groceries done?' } });
    fireEvent.keyDown(screen.getByRole('region', { name: t('mail.compose.newTitle') }), { key: 's', ctrlKey: true });
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]?.text).toBe('Can you get $$groceries done?');
    expect(refs.calls.filter((call) => call.url === '/api/refs/uses')).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.send'), exact: true } as Parameters<typeof screen.getByRole>[1]));
    await waitFor(() => expect(fake.changes.some((change) => change.type === 'EmailSubmission')).toBe(true));
    const sentText = saved().at(-1)?.text ?? '';
    expect(sentText).toBe(`Can you get Groceries (${t('core.refs.word.list')}) <${location.origin}/r/list/groceries> done?`);
    const submitted = fake.changes.find((change) => change.type === 'EmailSubmission') as { create: { send: { emailId: string } } };
    const place = { kind: 'mail.email', id: `a1/${submitted.create.send.emailId}`, title: 'Shopping' };
    await waitFor(() => expect(refs.calls.filter((call) => call.url === '/api/refs/uses').map((call) => call.body)).toEqual([{ place, tokens: [{ kind: 'list', name: 'groceries' }], audience: [] }]));

    const sent = toasts.value.find((item) => item.message === t('mail.compose.sent'));
    await sent?.undo?.();
    expect(refs.calls.filter((call) => call.url === '/api/refs/uses').map((call) => call.body)).toEqual([
      { place, tokens: [{ kind: 'list', name: 'groceries' }], audience: [] },
      { place, tokens: [], audience: [] },
    ]);
    refs.cleanup();
  });

  it('saves what was written when it goes away without Close (another message opened)', async () => {
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Plans' } });
    fireEvent.input(await message(), { target: { value: 'Draft text' } });
    leave();
    await waitFor(() => expect(saved()).toEqual([{ account: 'a1', subject: 'Plans', html: null, text: 'Draft text' }]));
  });

  it('keeps the text while the rich editor is still loading: saved, and switched back', async () => {
    open();
    fireEvent.input(await message(), { target: { value: 'Line one\nLine two' } });
    const options = () => screen.getByRole('button', { name: t('mail.compose.options') });
    fireEvent.click(options());
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.compose.richText') }));
    // Saved before the editor is there: the HTML body has the text, not nothing.
    fireEvent.keyDown(screen.getByRole('region', { name: t('mail.compose.newTitle') }), { key: 's', ctrlKey: true });
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]?.html).toContain('<p>Line one</p><p>Line two</p>');
    expect(saved()[0]?.text).toBe('Line one\nLine two');
    fireEvent.click(options());
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.compose.plainText') }));
    expect(((await message()) as HTMLTextAreaElement).value).toBe('Line one\nLine two');
  });

  it('keeps what was typed when switching plain text to rich and back', { timeout: 15_000 }, async () => {
    open();
    fireEvent.input(await message(), { target: { value: 'Line one\nLine two' } });
    const options = () => screen.getByRole('button', { name: t('mail.compose.options') });
    fireEvent.click(options());
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.compose.richText') }));
    await waitFor(() => expect(document.querySelector('.mail-editor .ProseMirror')?.textContent).toBe('Line oneLine two'), { timeout: 10_000 });
    // The rich editor is the Message box now.
    expect(screen.getByRole('textbox', { name: t('mail.compose.body') }).getAttribute('contenteditable')).toBe('true');
    fireEvent.click(options());
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.compose.plainText') }));
    expect(((await message()) as HTMLTextAreaElement).value).toBe('Line one\nLine two');
  });

  it('adds an @mentioned person to the message, as a chip', { timeout: 15_000 }, async () => {
    await setSetting('mail.compose_format', 'html');
    // People come from the person kind (the shell's directory and contacts).
    const person = { ...fakeListKind([{ kind: 'person', id: 'analima', title: 'Ana Lima', name: 'analima', avatar: { username: 'analima', email: 'ana@y.example' } }]), kind: 'person' as const, label: 'core.refs.kind.person' as const };
    const refs = setupFakeRefs({ kinds: [person] });
    open();
    type Typed = HTMLElement & { editor: { commands: { focus: (where: string) => boolean; insertContent: (html: string) => boolean } } };
    const dom = await waitFor(
      () => {
        const found = document.querySelector<Typed>('.mail-editor .ProseMirror');
        if (!found?.editor) throw new Error('the editor is loading');
        return found;
      },
      { timeout: 10_000 },
    );
    dom.editor.commands.focus('end');
    dom.editor.commands.insertContent('Hi @an');
    fireEvent.click(await screen.findByRole('option', { name: /Ana Lima/ }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: t('mail.compose.to') })).getByText('Ana Lima')).toBeTruthy());
    expect(dom.innerHTML).toContain('data-aird-ref="person:analima"');
    expect(dom.innerHTML).toContain('data-email="ana@y.example"');
    expect(dom.textContent).toContain('Hi @Ana Lima');
    refs.cleanup();
  });

  it('explains the signs from ⓘ, and a sign pressed there is typed where the cursor is', { timeout: 15_000 }, async () => {
    await setSetting('mail.compose_format', 'html');
    const refs = setupFakeRefs({ kinds: [fakeListKind([{ kind: 'list', id: 'L1', name: 'groceries', title: 'Groceries' }])] });
    open();
    type Typed = HTMLElement & { editor: { commands: { focus: (where: string) => boolean; insertContent: (html: string) => boolean } } };
    const dom = await waitFor(
      () => {
        const found = document.querySelector<Typed>('.mail-editor .ProseMirror');
        if (!found?.editor) throw new Error('the editor is loading');
        return found;
      },
      { timeout: 10_000 },
    );
    dom.editor.commands.focus('end');
    dom.editor.commands.insertContent('See ');
    fireEvent.click(screen.getByRole('button', { name: 'Signs and references' }));
    expect(await screen.findByRole('dialog', { name: 'Point at anything' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Type $$ for List' }));
    await waitFor(() => expect(dom.textContent).toContain('See $$'));
    // The sign opens its suggestions, as if typed.
    expect(await screen.findByRole('option', { name: /Groceries/ })).toBeTruthy();
    refs.cleanup();
  });

  it('minimises to the continue-draft bar, goes full screen, or pops out into a window of its own', async () => {
    minimised.value = [];
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Plans' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.window.full') }));
    expect(navigate).toHaveBeenLastCalledWith('/mail?account=a1&reader=full&compose=new', {});
    fireEvent.click(screen.getByRole('button', { name: t('mail.window.minimise') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(minimised.value).toEqual([{ account: 'a1', id: 'id1', subject: 'Plans', to: '' }]);
    leave();

    const popup = vi.fn(() => ({ focus: () => undefined }));
    vi.stubGlobal('open', popup);
    onClose.mockReset();
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Elsewhere' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.window.popOut') }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(popup).toHaveBeenCalledWith('/mail?account=a1&compose=draft%3Aa1%3Aid2&solo=1', 'aird-mail-compose-draft_a1_id2', 'popup,width=760,height=800');
    vi.unstubAllGlobals();
  });

  it('without a connection, saves the draft and keeps the send for when it is back', async () => {
    fake.online = false;
    open();
    await message();
    fireEvent.input(screen.getByRole('combobox', { name: t('mail.compose.to') }), { target: { value: 'ben@example.com,' } });
    fireEvent.input(subject(), { target: { value: 'Offline' } });
    fireEvent.input(await message(), { target: { value: 'Written on the train.' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.send'), exact: true } as Parameters<typeof screen.getByRole>[1]));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(toasts.value.at(-1)?.message).toBe(t('mail.compose.queuedOffline'));
    expect(pendingSends.value).toHaveLength(1);
    const messageId = pendingSends.value[0]?.messageId ?? '';
    expect(messageId).toMatch(/@one\.example$/);
    await waitFor(() => expect(fake.changes).toHaveLength(1));
    // The draft carries the Message-ID it will be found by; nothing is submitted yet.
    expect(fake.changes[0]).toMatchObject({ type: 'Email', create: { draft: { subject: 'Offline', messageId: [messageId] } } });
    expect(pendingSends.value[0]).toMatchObject({ account: 'a1', identityId: 'i1', subject: 'Offline', to: [{ email: 'ben@example.com' }], boxes: { drafts: 'a1-drafts', sent: 'a1-sent' }, serverHold: 3600 });
  });

  it('attaches files from the device, refusing one over the server’s upload limit', async () => {
    const section = open();
    await message();
    const huge = new File(['x'], 'film.mov', { type: 'video/quicktime' });
    Object.defineProperty(huge, 'size', { value: 60_000_000 });
    const small = new File(['Revenue 42'], 'figures.txt', { type: 'text/plain' });
    fireEvent.change(section.querySelector('input[type=file]') as HTMLInputElement, { target: { files: [huge, small] } });
    expect(toasts.value.at(-1)?.message).toBe(t('mail.compose.tooBigToUpload', { name: 'film.mov', limit: formatSize(50_000_000) }));
    const uploads = await screen.findByRole('list', { name: t('mail.compose.attachments') });
    await waitFor(() => expect(uploads.querySelector('progress')).toBeNull());
    expect(uploads.textContent).toContain('figures.txt');
    expect(uploads.textContent).not.toContain('film.mov');
  });

  it('stops for missing recipients without saving or sending anything', async () => {
    open();
    await message();
    fireEvent.input(subject(), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.send'), exact: true } as Parameters<typeof screen.getByRole>[1]));
    await waitFor(() => expect(toasts.value.at(-1)?.message).toBe(t('mail.compose.noRecipients')));
    expect(fake.changes).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });
});
