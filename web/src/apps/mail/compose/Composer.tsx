// Writing mail: new, reply, reply all, forward, redirect, edit as new, a draft
// continued or a mailto: link. Recipients as chips with suggestions, the
// sending identity (send as or on behalf of a shared mailbox), the rich
// editor (TipTap, loaded only here) or plain text, attachments with progress
// (from the device or from Files), signatures, templates, autosaved drafts,
// checks before sending, undo send, send later and follow-up reminders.
import type { Ref } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Dialog, confirmDialog, promptDialog } from '@kit/dialog';
import { DateField, TimeField } from '@kit/datetime';
import { TextArea, TextField } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { useBreakpoint } from '@kit/layout';
import type { MessageKey } from '@contracts/ui';
import type { MailFileAttached, Me } from '@contracts/wire.generated';
import { getSetting, setSetting, t, useMe } from '@shell';
import { addDays, formatInstant, localTimeZone, toInstant, todayIn, type PlainDate, type PlainTime } from '@lib/time';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { DETAIL_PROPS } from '../data/props';
import { loadBody, escapeHtml, htmlToText } from '../data/bodies';
import { loadRecords } from '../data/load';
import { applyUpdates } from '../data/mutate';
import { useIdentities, myAddresses } from '../data/identities';
import { KEYWORD, whereOf, type Email, type Identity } from '../data/types';
import type { Template } from '../settings/defs';
import { readCompose, type ComposeTarget } from '../state/compose-route';
import { go, type MailRoute } from '../state/route';
import { announceReply, repliersOf } from '../state/presence';
import { fullTime } from '../list/MailRow';
import { formatSize, fileIcon } from '../reader/attachments-data';
import type { MailEditor } from './editor';
import { FilesPicker } from './FilesPicker';
import { Recipients } from './Recipients';
import {
  attribution,
  externalRecipients,
  forwardHeaderHtml,
  forwardSubject,
  mentionsAttachment,
  parseMailto,
  pickIdentity,
  quoteHtml,
  quoteText,
  replyAddresses,
  replySubject,
  replyThreading,
  type Draft,
  type Part,
  type Recipient,
} from './model';
import { DraftSaver, followUp, sendDraft } from './send';

interface Upload {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly blobId: string | null;
  readonly progress: number;
  readonly error: string | null;
  readonly cid?: string;
  readonly abort?: () => void;
}

interface Initial {
  readonly account: string;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  readonly subject: string;
  /** The editable part. */
  readonly html: string;
  /** Quoted original or forwarded message, kept below the editor. */
  readonly quote: { readonly html: string; readonly text: string } | null;
  readonly attachments: readonly Upload[];
  readonly inReplyTo: readonly string[];
  readonly references: readonly string[];
  readonly original: Email | null;
  readonly draftId: string | null;
  readonly identityId: string | null;
}

const AUTOSAVE_MS = 2500;
const RECENT_MAX = 200;

function addresses(list: Email['to']): Recipient[] {
  return (list ?? []).map((address) => (address.name ? { name: address.name, email: address.email } : { email: address.email }));
}

async function loadOriginal(account: string, id: string): Promise<Email | null> {
  const records = await loadRecords<Email>(whereOf(account, 'Email'), [id], DETAIL_PROPS);
  return records.get(id) ?? null;
}

async function prepare(target: ComposeTarget, fallbackAccount: string, me: ReadonlySet<string>): Promise<Initial> {
  const empty: Initial = { account: fallbackAccount, to: [], cc: [], bcc: [], subject: '', html: '', quote: null, attachments: [], inReplyTo: [], references: [], original: null, draftId: null, identityId: null };
  if (target.mode === 'new') return empty;
  if (target.mode === 'mailto') {
    const fields = parseMailto(target.mailto ?? '');
    return { ...empty, to: fields.to, cc: fields.cc, bcc: fields.bcc, subject: fields.subject, html: fields.body ? escapeHtml(fields.body).replace(/\r?\n/g, '<br>') : '', inReplyTo: fields.inReplyTo ? [fields.inReplyTo] : [] };
  }
  const account = target.account ?? fallbackAccount;
  const original = target.emailId ? await loadOriginal(account, target.emailId) : null;
  if (!original) return { ...empty, account };
  const body = await loadBody(account, original.id).catch(() => null);
  const when = original.sentAt ?? original.receivedAt;
  const whenText = when ? fullTime(Date.parse(when)) : '';
  const files: Upload[] = (original.attachments ?? [])
    .filter((part) => part.blobId)
    .map((part) => ({ key: part.blobId ?? '', name: part.name ?? 'attachment', type: part.type ?? 'application/octet-stream', size: part.size ?? 0, blobId: part.blobId ?? null, progress: 1, error: null, ...(part.cid && part.disposition === 'inline' ? { cid: part.cid.replace(/^<|>$/g, '') } : {}) }));
  switch (target.mode) {
    case 'draft':
      return { ...empty, account, to: addresses(original.to), cc: addresses(original.cc), bcc: addresses(original.bcc), subject: original.subject ?? '', html: body?.html ?? '', attachments: files, inReplyTo: original.inReplyTo ?? [], references: original.references ?? [], draftId: original.id, original };
    case 'editAsNew':
      return { ...empty, account, to: addresses(original.to), cc: addresses(original.cc), bcc: addresses(original.bcc), subject: original.subject ?? '', html: body?.html ?? '', attachments: files };
    case 'redirect':
    case 'forward': {
      const header = forwardHeaderHtml(original, whenText, {
        title: t('mail.compose.forwarded'),
        from: t('mail.details.from'),
        date: t('mail.details.date'),
        subject: t('mail.details.subject'),
        to: t('mail.details.to'),
        cc: t('mail.details.cc'),
      });
      const html = `${header}${body?.html ?? ''}`;
      return { ...empty, account, subject: forwardSubject(original.subject), quote: { html, text: `${htmlToText(header)}\n${body?.text ?? ''}` }, attachments: files, original };
    }
    default: {
      const all = target.mode === 'replyAll';
      const who = replyAddresses(original, me, all);
      const intro = attribution(original, whenText);
      const threading = replyThreading(original);
      return {
        ...empty,
        account,
        to: who.to,
        cc: who.cc,
        subject: replySubject(original.subject),
        quote: { html: quoteHtml(original, body?.html ?? escapeHtml(original.preview ?? ''), intro), text: quoteText(body?.text ?? original.preview ?? '', intro) },
        inReplyTo: threading.inReplyTo,
        references: threading.references,
        original,
      };
    }
  }
}

function rememberRecipients(list: readonly Recipient[]): void {
  const recent = getSetting<readonly Recipient[]>('mail.recent_recipients') ?? [];
  const fresh = list.map((item) => item.email.toLowerCase());
  void setSetting('mail.recent_recipients', [...list, ...recent.filter((item) => !fresh.includes(item.email.toLowerCase()))].slice(0, RECENT_MAX));
}

function signatureOf(identity: Identity | null): { html: string; text: string } | null {
  if (!identity) return null;
  const html = (identity.htmlSignature ?? '').trim();
  const text = (identity.textSignature ?? '').trim();
  if (!html && !text) return null;
  return { html: html || escapeHtml(text).replace(/\n/g, '<br>'), text: text || htmlToText(html) };
}

const FONTS: Readonly<Record<string, string>> = { sans: "Arial, Helvetica, sans-serif", serif: "Georgia, 'Times New Roman', serif", mono: "'Courier New', Courier, monospace" };
const SIZES: Readonly<Record<string, string>> = { small: '13px', normal: '14px', large: '17px' };

/** The writing font and size (settings), for the editor and for what is sent. */
function composeStyle(): string {
  return `font-family:${FONTS[getSetting<string>('mail.compose_font')] ?? FONTS.sans};font-size:${SIZES[getSetting<string>('mail.compose_size')] ?? SIZES.normal}`;
}

/** Send-later presets: later today, tomorrow morning, next Monday. */
function presets(now = Date.now()): { id: string; label: string; at: number }[] {
  const zone = localTimeZone();
  const today = todayIn(zone, now);
  const at = (date: PlainDate, hour: number) => toInstant(date, { hour, minute: 0 }, zone);
  const out: { id: string; label: string; at: number }[] = [];
  const evening = at(today, 18);
  if (evening - now > 3600_000) out.push({ id: 'evening', label: t('mail.later.thisEvening'), at: evening });
  out.push({ id: 'morning', label: t('mail.later.tomorrowMorning'), at: at(addDays(today, 1), 8) });
  out.push({ id: 'afternoon', label: t('mail.later.tomorrowAfternoon'), at: at(addDays(today, 1), 13) });
  const weekday = new Date(now).getDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  out.push({ id: 'monday', label: t('mail.later.monday'), at: at(addDays(today, toMonday), 8) });
  return out;
}

function LaterDialog({ open, onClose, onPick }: Readonly<{ open: boolean; onClose: () => void; onPick: (at: number) => void }>) {
  const zone = localTimeZone();
  const [date, setDate] = useState<PlainDate | null>(addDays(todayIn(zone), 1));
  const [time, setTime] = useState<PlainTime | null>({ hour: 8, minute: 0 });
  const at = date && time ? toInstant(date, time, zone) : null;
  const past = at !== null && at <= Date.now();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('mail.later.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.later.cancel')}
          </Button>
          <Button variant="primary" disabled={at === null || past} onClick={() => at !== null && onPick(at)}>
            {t('mail.later.schedule')}
          </Button>
        </>
      }
    >
      <div class="grid gap-3">
        <DateField label={t('mail.later.date')} value={date} onValue={setDate} min={todayIn(zone)} prefer="future" />
        <TimeField label={t('mail.later.time')} value={time} onValue={setTime} step={30} error={past ? t('mail.later.past') : null} />
        {at !== null && !past ? <p class="text-sm text-fg-muted">{t('mail.later.when', { when: formatInstant(at, { dateStyle: 'full', timeStyle: 'short' }) })}</p> : null}
      </div>
    </Dialog>
  );
}

type SaveState = 'idle' | 'saving' | 'saved' | 'failed';
type Priority = 'high' | 'normal' | 'low';
type Mode = ComposeTarget['mode'];
type Signature = { readonly html: string; readonly text: string };
type SetUploads = (update: (old: readonly Upload[]) => readonly Upload[]) => void;

interface InlineImage {
  readonly blobId: string;
  readonly cid: string;
  readonly type: string;
  readonly name: string;
  readonly size: number;
}

const NO_TEXT: Signature = { html: '', text: '' };
const PRIORITIES = ['high', 'normal', 'low'] as const satisfies readonly Priority[];
const REPLYING: ReadonlySet<Mode> = new Set<Mode>(['reply', 'replyAll', 'forward']);
const ANSWERING: ReadonlySet<Mode> = new Set<Mode>(['reply', 'replyAll', 'forward', 'redirect']);
const TITLES: Partial<Readonly<Record<Mode, MessageKey>>> = { reply: 'mail.compose.replyTitle', replyAll: 'mail.compose.replyTitle', forward: 'mail.compose.forwardTitle' };
const SAVED_TEXT: Readonly<Record<SaveState, MessageKey | null>> = { idle: null, saving: 'mail.compose.saving', saved: 'mail.compose.saved', failed: 'mail.compose.saveFailedShort' };

/** The signature as it goes into the message, with the "-- " line when that's on. */
function signatureBlock(sig: Signature | null): Signature {
  if (!sig) return NO_TEXT;
  const delimiter = getSetting<boolean>('mail.signature_delimiter') === true;
  return { html: `<div class="aird-signature">${delimiter ? '-- <br>' : ''}${sig.html}</div>`, text: `${delimiter ? '-- \n' : ''}${sig.text}` };
}

/** The footer set for everyone in the company, if there is one. */
function companyFooter(): Signature {
  const footer = getSetting<Signature | null>('mail.company_signature');
  return footer?.text ? { html: `<div class="aird-footer">${footer.html}</div>`, text: footer.text } : NO_TEXT;
}

/** Own text, signature, quote and footer, in the order the signature setting asks for. */
function inOrder<T>(own: T, sig: T, quote: T, footer: T): T[] {
  return getSetting<string>('mail.signature_placement') === 'bottom' ? [own, quote, sig, footer] : [own, sig, quote, footer];
}

interface BodyInput {
  readonly plain: boolean;
  readonly text: string;
  readonly editor: MailEditor | null;
  readonly signature: Signature | null;
  readonly quote: Signature | null;
  readonly images: ReadonlyMap<string, InlineImage>;
}

/** The message body: HTML (null in plain text), text, and the inline images the HTML uses. */
function assembleBody(input: BodyInput): { html: string | null; text: string; inline: Part[] } {
  const sig = signatureBlock(input.signature);
  const footer = companyFooter();
  const quote = input.quote ?? NO_TEXT;
  const ownText = input.plain ? input.text : (input.editor?.getText() ?? input.text);
  const text = inOrder(ownText, sig.text, quote.text, footer.text).filter(Boolean).join('\n\n').trim();
  if (input.plain) return { html: null, text, inline: [] };
  const own = input.editor?.getHTML() ?? '';
  const styled = own ? `<div style="${composeStyle()}">${own}</div>` : '';
  let html = inOrder(styled, sig.html, quote.html, footer.html).filter(Boolean).join('<br>');
  // Inline images: their object URLs become cid: references.
  for (const [url, part] of input.images) html = html.split(url).join(`cid:${part.cid}`);
  const inline = [...input.images.values()].filter((part) => html.includes(`cid:${part.cid}`)).map(({ blobId, type, name, size, cid }) => ({ blobId, type, name, size, cid }));
  return { html, text, inline };
}

const asRecipient = (item: { readonly name?: string | null; readonly email: string }): Recipient => ({ ...(item.name ? { name: item.name } : {}), email: item.email });

/** Who it's from: the identity, else my own address. */
function fromFor(identity: Identity | null, me: Me | null): Recipient {
  if (!identity) return { email: me?.mail.primary ?? '' };
  return { ...(identity.name ? { name: identity.name } : {}), email: identity.email ?? '' };
}

/** In a shared mailbox set to "on behalf of", I'm the sender of mail from the shared address. */
function onBehalfOf(account: MailAccount | undefined, from: Recipient, me: Me | null): Recipient | null {
  const mine = me?.mail.primary;
  if (!account || account.isPersonal || !mine || mine.toLowerCase() === from.email.toLowerCase()) return null;
  if ((getSetting<Readonly<Record<string, string>>>('mail.send_mode') ?? {})[account.id] !== 'behalf') return null;
  const name = me?.user.displayName;
  return { email: mine, ...(name ? { name } : {}) };
}

/** Uploaded attachments as message parts (ones still uploading are left out). */
function uploadParts(uploads: readonly Upload[]): Part[] {
  return uploads.flatMap((item) => (item.blobId ? [{ blobId: item.blobId, type: item.type, name: item.name, size: item.size, ...(item.cid ? { cid: item.cid } : {}) }] : []));
}

const domainsOf = (identities: readonly Identity[]) => new Set(identities.map((item) => (item.email ?? '').split('@')[1]?.toLowerCase() ?? '').filter(Boolean));

/** Upload one attachment, showing its progress in the list. */
function startUpload(account: string, file: File, setUploads: SetUploads, onDone: () => void): void {
  const key = crypto.randomUUID();
  const controller = new AbortController();
  const patch = (part: Partial<Upload> | ((item: Upload) => Partial<Upload>)) => setUploads((old) => old.map((item) => (item.key === key ? { ...item, ...(typeof part === 'function' ? part(item) : part) } : item)));
  setUploads((old) => [...old, { key, name: file.name, type: file.type || 'application/octet-stream', size: file.size, blobId: null, progress: 0, error: null, abort: () => controller.abort() }]);
  getEngine()
    .upload(account, file, { signal: controller.signal, onProgress: (loaded, all) => patch((item) => ({ progress: all ? loaded / all : item.progress })) })
    .then(
      (result) => {
        patch((item) => ({ blobId: result.blobId, type: result.type || item.type, progress: 1 }));
        onDone();
      },
      (error: unknown) => {
        if (!controller.signal.aborted) patch({ error: error instanceof Error ? error.message : t('mail.compose.uploadFailed') });
      },
    );
}

type Problem = { readonly key: MessageKey; readonly tone: 'warning' | 'error' };

/** What stops sending before anything is asked: nobody to send to, or attachments not ready. */
function sendBlocker(recipients: number, uploads: readonly Upload[]): Problem | null {
  if (!recipients) return { key: 'mail.compose.noRecipients', tone: 'error' };
  if (uploads.some((item) => !item.blobId && !item.error)) return { key: 'mail.compose.waitUploads', tone: 'warning' };
  if (uploads.some((item) => item.error)) return { key: 'mail.compose.failedUploads', tone: 'error' };
  return null;
}

/** Nothing to send from: no identity, or an account that can't send. */
function cannotSend(account: MailAccount | undefined, identity: Identity | null): MessageKey | null {
  if (!identity) return 'mail.compose.noIdentity';
  return account?.canSubmit ? null : 'mail.compose.cannotSend';
}

interface Question {
  readonly needed: boolean;
  readonly title: MessageKey;
  readonly body: string;
  readonly confirm: MessageKey;
}

/** Ask each question that applies, in order; false as soon as one is declined. */
async function confirmAll(questions: readonly Question[]): Promise<boolean> {
  for (const question of questions) {
    if (question.needed && !(await confirmDialog({ title: t(question.title), body: question.body, confirmLabel: t(question.confirm) }))) return false;
  }
  return true;
}

interface CheckInput {
  readonly recipients: readonly Recipient[];
  readonly subject: string;
  readonly body: string;
  readonly uploads: readonly Upload[];
  readonly ownDomains: ReadonlySet<string>;
}

/** The questions before sending: no subject, a forgotten attachment, people outside, and "send this?". */
function sendQuestions(input: CheckInput): Question[] {
  const outside = externalRecipients(input.recipients, input.ownDomains);
  return [
    { needed: !input.subject.trim(), title: 'mail.compose.noSubjectTitle', body: t('mail.compose.noSubject'), confirm: 'mail.compose.sendAnyway' },
    { needed: getSetting<boolean>('mail.check_attachments') === true && !input.uploads.length && mentionsAttachment(`${input.subject}\n${input.body}`), title: 'mail.compose.forgotTitle', body: t('mail.compose.forgot'), confirm: 'mail.compose.sendAnyway' },
    { needed: getSetting<boolean>('mail.confirm_external') === true && outside.length > 0 && input.ownDomains.size > 0, title: 'mail.compose.externalTitle', body: t('mail.compose.externalBody', { list: outside.map((item) => item.email).join(', ') }), confirm: 'mail.compose.send' },
    { needed: getSetting<boolean>('mail.confirm_send') === true, title: 'mail.compose.confirmTitle', body: t('mail.compose.confirmBody', { count: input.recipients.length }), confirm: 'mail.compose.send' },
  ];
}

/** After replying or forwarding: mark the original answered or forwarded, and read or archived as the settings say. */
function markOriginal(account: string, set: MailboxSet | undefined, mode: Mode | undefined, original: Email | null, label: string): void {
  if (!original || !mode || !ANSWERING.has(mode)) return;
  const replying = mode === 'reply' || mode === 'replyAll';
  const patch: Record<string, unknown> = { [`keywords/${replying ? KEYWORD.answered : KEYWORD.forwarded}`]: true };
  if (replying && getSetting<boolean>('mail.mark_read_on_reply')) patch['keywords/$seen'] = true;
  const inbox = set?.byRole.get('inbox')?.id;
  const archive = set?.byRole.get('archive')?.id;
  if (replying && getSetting<boolean>('mail.archive_on_reply') && inbox && archive && original.mailboxIds?.[inbox]) {
    patch[`mailboxIds/${inbox}`] = null;
    patch[`mailboxIds/${archive}`] = true;
  }
  applyUpdates(account, new Map([[original.id, patch]]), label);
}

/** "Sent" (or "Scheduled for …") with Undo, which brings the draft back. */
function announceSent(sendAt: number | null, undoSeconds: number, undo: () => Promise<void>): void {
  toast({
    message: sendAt ? t('mail.compose.scheduled', { when: formatInstant(sendAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('mail.compose.sent'),
    tone: 'success',
    timeoutMs: sendAt ? 8000 : Math.max(5000, undoSeconds * 1000),
    undo: async () => {
      await undo();
      toast({ message: sendAt ? t('mail.compose.unscheduled') : t('mail.compose.unsent'), tone: 'info' });
    },
  });
}

/** Fill {{name}}, {{first_name}}, {{my_name}} and {{date}} in a template's subject and body. */
function fillTemplate(template: Template, fields: Readonly<Record<string, string>>): Template {
  const fill = (value: string, html: boolean) => value.replace(/\{\{\s*(name|first_name|my_name|date)\s*\}\}/g, (_, key: string) => (html ? escapeHtml(fields[key] ?? '') : (fields[key] ?? '')));
  return { ...template, subject: fill(template.subject, false), html: fill(template.html, true) };
}

function templateFields(first: Recipient | undefined, identity: Identity | null, me: Me | null): Record<string, string> {
  return {
    name: first?.name ?? first?.email ?? '',
    first_name: (first?.name ?? '').split(/\s+/)[0] ?? '',
    my_name: identity?.name || me?.user.displayName || '',
    date: formatInstant(Date.now(), { dateStyle: 'long' }),
  };
}

/** Templates, favourites first, then the most recently used. */
function sortedTemplates(): Template[] {
  return [...(getSetting<readonly Template[]>('mail.templates') ?? [])].sort((a, b) => Number(b.favourite ?? false) - Number(a.favourite ?? false) || (b.usedAt ?? 0) - (a.usedAt ?? 0));
}

function markTemplateUsed(id: string): void {
  const list = getSetting<readonly Template[]>('mail.templates') ?? [];
  void setSetting('mail.templates', list.map((item) => (item.id === id ? { ...item, usedAt: Date.now() } : item)));
}

/** Save what's written as a new template. */
async function saveAsTemplate(subject: string, html: string): Promise<void> {
  const name = (await promptDialog({ title: t('mail.compose.saveTemplate'), label: t('mail.templates.name'), value: subject, confirmLabel: t('mail.templates.save') }))?.trim();
  if (!name) return;
  const list = getSetting<readonly Template[]>('mail.templates') ?? [];
  await setSetting('mail.templates', [...list, { id: crypto.randomUUID(), name, subject, html }]);
  toast({ message: t('mail.templates.saved', { name }), tone: 'success' });
}

interface FormatButton {
  readonly id: string;
  readonly icon: string;
  readonly label: string;
  readonly active: boolean;
  readonly run: () => void;
}

async function askLink(editor: MailEditor): Promise<void> {
  const href = await promptDialog({ title: t('mail.format.link'), label: t('mail.format.linkUrl'), value: editor.linkAt() ?? 'https://', confirmLabel: t('mail.format.apply') });
  if (href !== null) editor.link(href.trim() || null);
}

function formatButtons(editor: MailEditor): FormatButton[] {
  const mark = (name: Parameters<MailEditor['toggle']>[0], icon: string, label: string): FormatButton => ({ id: name, icon, label, active: editor.isActive(name), run: () => editor.toggle(name) });
  return [
    mark('bold', 'bold', t('mail.format.bold')),
    mark('italic', 'italic', t('mail.format.italic')),
    mark('underline', 'underline', t('mail.format.underline')),
    mark('strike', 'strikethrough', t('mail.format.strike')),
    { id: 'bullet', icon: 'list', label: t('mail.format.bullets'), active: editor.isActive('bulletList'), run: () => editor.list('bullet') },
    { id: 'ordered', icon: 'list-ordered', label: t('mail.format.numbers'), active: editor.isActive('orderedList'), run: () => editor.list('ordered') },
    { id: 'quote', icon: 'text-quote', label: t('mail.format.quote'), active: editor.isActive('blockquote'), run: () => editor.quote() },
    { id: 'link', icon: 'link', label: t('mail.format.link'), active: editor.isActive('link'), run: () => void askLink(editor) },
  ];
}

function formatMenu(editor: MailEditor): MenuEntry[] {
  return [
    { id: 'h1', label: t('mail.format.heading'), icon: 'heading', run: () => editor.heading(2) },
    { id: 'p', label: t('mail.format.paragraph'), icon: 'pilcrow', run: () => editor.heading(null) },
    { id: 'code', label: t('mail.format.code'), icon: 'code', run: () => editor.codeBlock() },
    { id: 'table', label: t('mail.format.table'), icon: 'table', run: () => editor.table() },
    { kind: 'separator' },
    { id: 'left', label: t('mail.format.alignLeft'), icon: 'align-left', run: () => editor.align('left') },
    { id: 'center', label: t('mail.format.alignCenter'), icon: 'align-center', run: () => editor.align('center') },
    { id: 'right', label: t('mail.format.alignRight'), icon: 'align-right', run: () => editor.align('right') },
    { kind: 'separator' },
    { id: 'highlight', label: t('mail.format.highlight'), icon: 'highlighter', run: () => editor.toggle('highlight') },
    {
      id: 'size',
      label: t('mail.format.size'),
      icon: 'a-large-small',
      items: [
        { id: 'small', label: t('mail.format.small'), run: () => editor.fontSize('0.85em') },
        { id: 'normal', label: t('mail.format.normal'), run: () => editor.fontSize(null) },
        { id: 'large', label: t('mail.format.large'), run: () => editor.fontSize('1.25em') },
        { id: 'huge', label: t('mail.format.huge'), run: () => editor.fontSize('1.75em') },
      ],
    },
    {
      id: 'font',
      label: t('mail.format.font'),
      icon: 'type',
      items: [
        { id: 'sans', label: t('mail.format.sans'), run: () => editor.fontFamily(null) },
        { id: 'serif', label: t('mail.format.serif'), run: () => editor.fontFamily('Georgia, serif') },
        { id: 'mono', label: t('mail.format.mono'), run: () => editor.fontFamily('ui-monospace, monospace') },
      ],
    },
    { id: 'clear', label: t('mail.format.clear'), icon: 'remove-formatting', run: () => editor.clearFormatting() },
  ];
}

/** Send later (presets and a chosen time) and send with a follow-up reminder. */
function laterMenu(send: (at: number | null, remindDays?: number) => void, custom: () => void): MenuEntry[] {
  return [
    { kind: 'heading', label: t('mail.later.heading') },
    ...presets().map((preset) => ({ id: preset.id, label: preset.label, hint: formatInstant(preset.at, { weekday: 'short', hour: 'numeric', minute: '2-digit' }), icon: 'clock', run: () => send(preset.at) })),
    { id: 'custom', label: t('mail.later.custom'), icon: 'calendar-clock', run: custom },
    { kind: 'separator' },
    { kind: 'heading', label: t('mail.followUp.heading') },
    ...[1, 3, 7].map((days) => ({ id: `remind-${days}`, label: t('mail.followUp.sendRemind', { count: days }), icon: 'bell-ring', run: () => send(null, days) })),
  ];
}

function templateEntries(templates: readonly Template[], insert: (template: Template) => void): MenuEntry[] {
  if (!templates.length) return [];
  return [
    { kind: 'separator' },
    { id: 'templates', label: t('mail.compose.templates'), icon: 'file-text', items: templates.slice(0, 20).map((template) => ({ id: template.id, label: template.name, ...(template.category ? { hint: template.category } : {}), run: () => insert(template) })) },
  ];
}

interface OptionsInput {
  readonly plain: boolean;
  readonly withSignature: boolean;
  readonly hasSignature: boolean;
  readonly receipt: boolean;
  readonly priority: Priority;
  readonly onPlain: () => void;
  readonly onSignature: () => void;
  readonly onReceipt: () => void;
  readonly onPriority: (value: Priority) => void;
  readonly onTemplate: (template: Template) => void;
  readonly onSaveTemplate: () => Promise<void>;
  readonly onDiscard: () => void;
}

/** The composer's options: plain text, signature, receipt, priority, templates and discard. */
function optionsMenu(input: OptionsInput): MenuEntry[] {
  return [
    { id: 'plain', label: input.plain ? t('mail.compose.richText') : t('mail.compose.plainText'), icon: 'type', run: input.onPlain },
    { id: 'signature', label: t('mail.compose.signature'), checked: input.withSignature, disabled: !input.hasSignature, run: input.onSignature },
    { id: 'receipt', label: t('mail.compose.askReceipt'), checked: input.receipt, run: input.onReceipt },
    { id: 'priority', label: t('mail.compose.priority'), items: PRIORITIES.map((value) => ({ id: value, label: t(`mail.compose.priority.${value}`), checked: input.priority === value, run: () => input.onPriority(value) })) },
    ...templateEntries(sortedTemplates(), input.onTemplate),
    { id: 'saveTemplate', label: t('mail.compose.saveTemplate'), icon: 'file-plus', run: input.onSaveTemplate },
    { kind: 'separator' },
    { id: 'discard', label: t('mail.compose.discard'), icon: 'trash', danger: true, run: input.onDiscard },
  ];
}

/** Load what the composer starts with, again whenever the target changes. */
function useInitial(target: ComposeTarget | null, key: string | null | undefined, fallbackAccount: string, apply: (ready: Initial) => void): { initial: Initial | null; failed: boolean } {
  const [initial, setInitial] = useState<Initial | null>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(apply);
  latest.current = apply;
  useEffect(() => {
    if (!target) return undefined;
    let live = true;
    setInitial(null);
    setFailed(false);
    prepare(target, fallbackAccount, myAddresses()).then(
      (ready) => {
        if (!live) return;
        setInitial(ready);
        latest.current(ready);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [key]);
  return { initial, failed };
}

interface EditorCallbacks {
  readonly onChange: () => void;
  readonly onImage: (file: File) => Promise<string | null>;
  readonly onFiles: (files: readonly File[]) => void;
  readonly onSubmit: () => void;
  /** Put the cursor in the body once it's ready (the recipients are filled in already). */
  readonly focus: boolean;
}

/** TipTap, loaded only when the composer needs it. Returns whether it's ready. */
function useEditor(host: { readonly current: HTMLDivElement | null }, editor: { current: MailEditor | null }, initial: Initial | null, plain: boolean, callbacks: EditorCallbacks): boolean {
  const [ready, setReady] = useState(false);
  const [, setTick] = useState(0);
  // The editor lives longer than one render: it calls whatever the latest render passed.
  const latest = useRef(callbacks);
  latest.current = callbacks;
  useEffect(() => {
    if (plain || !initial || !host.current) return undefined;
    let destroyed = false;
    void import('./editor').then(({ createEditor }) => {
      if (destroyed || !host.current) return;
      const made = createEditor({
        element: host.current,
        html: initial.html,
        placeholder: t('mail.compose.placeholder'),
        label: t('mail.compose.body'),
        dir: getSetting<'auto' | 'ltr' | 'rtl'>('mail.compose_direction') ?? 'auto',
        spellcheck: true,
        lang: getSetting<string>('mail.compose_language') ?? '',
        onChange: () => latest.current.onChange(),
        onImage: (file) => latest.current.onImage(file),
        onFiles: (files) => latest.current.onFiles(files),
        onSubmit: () => latest.current.onSubmit(),
      });
      editor.current = made;
      made.onState(() => setTick((count) => count + 1));
      setReady(true);
      if (latest.current.focus) made.focus('start');
    });
    return () => {
      destroyed = true;
      editor.current?.destroy();
      editor.current = null;
      setReady(false);
    };
  }, [plain, initial]);
  return ready;
}

/** Tell others in a shared mailbox that I'm replying to this message. */
function useReplyPresence(target: ComposeTarget | null, accounts: readonly MailAccount[]): void {
  useEffect(() => {
    if (!target?.emailId || !target.account || !REPLYING.has(target.mode)) return undefined;
    const shared = accounts.find((item) => item.id === target.account);
    if (!shared || shared.isPersonal) return undefined;
    return announceReply(target.account, target.emailId);
  }, [target?.emailId]);
}

/** Someone else in a shared mailbox is replying to the same message. */
function OthersReplying({ target }: Readonly<{ target: ComposeTarget }>) {
  const others = target.emailId && target.account ? repliersOf(target.account, target.emailId) : [];
  if (!others.length) return null;
  return (
    <div class="mail-banner mail-banner-warning" role="status">
      <Icon name="users" size={16} />
      <span class="mail-banner-text">{t('mail.compose.othersReplying', { names: others.map((person) => person.user.name ?? person.user.username ?? '').join(', ') })}</span>
    </div>
  );
}

interface FromProps {
  readonly account: string;
  readonly identityId: string | null;
  readonly accounts: readonly MailAccount[];
  readonly identities: readonly Identity[];
  readonly onPick: (account: string, identityId: string | null) => void;
}

/** From: this account's identities, and the other accounts that can send. */
function FromField({ account, identityId, accounts, identities, onPick }: FromProps) {
  return (
    <div class="mail-field-row">
      <label class="mail-recipients-label" for="mail-from">
        {t('mail.compose.from')}
      </label>
      <select
        id="mail-from"
        class="select select-sm select-ghost mail-from"
        value={`${account}|${identityId ?? ''}`}
        onChange={(event) => {
          const [nextAccount = account, nextIdentity = ''] = event.currentTarget.value.split('|');
          onPick(nextAccount, nextIdentity || null);
        }}
      >
        {accounts
          .filter((item) => item.canSubmit)
          .map((item) =>
            item.id === account ? (
              identities.map((choice) => (
                <option key={choice.id} value={`${item.id}|${choice.id}`}>
                  {choice.name ? `${choice.name} <${choice.email}>` : choice.email}
                </option>
              ))
            ) : (
              <option key={item.id} value={`${item.id}|`}>
                {item.name}
              </option>
            ),
          )}
      </select>
    </div>
  );
}

function CcToggles({ showCc, showBcc, onCc, onBcc }: Readonly<{ showCc: boolean; showBcc: boolean; onCc: () => void; onBcc: () => void }>) {
  return (
    <span class="mail-cc-toggles">
      {showCc ? null : (
        <button type="button" class="mail-link-btn" onClick={onCc}>
          {t('mail.compose.cc')}
        </button>
      )}
      {showBcc ? null : (
        <button type="button" class="mail-link-btn" onClick={onBcc}>
          {t('mail.compose.bcc')}
        </button>
      )}
    </span>
  );
}

function FormatBar({ hidden, editor }: Readonly<{ hidden: boolean; editor: MailEditor | null }>) {
  if (hidden) return null;
  return (
    <div class="mail-format-bar" role="toolbar" aria-label={t('mail.format.toolbar')}>
      {editor ? (
        <>
          {formatButtons(editor).map((item) => (
            <IconButton key={item.id} icon={item.icon} label={item.label} pressed={item.active} size="xs" onClick={item.run} />
          ))}
          <MenuButton icon="more-horizontal" size="xs" label={t('mail.format.more')} entries={formatMenu(editor)} />
          <IconButton icon="undo-2" label={t('mail.format.undo')} size="xs" onClick={() => editor.undo()} />
          <IconButton icon="redo-2" label={t('mail.format.redo')} size="xs" onClick={() => editor.redo()} />
        </>
      ) : null}
    </div>
  );
}

interface BodyEditorProps {
  readonly plain: boolean;
  readonly text: string;
  readonly onText: (value: string) => void;
  readonly host: Ref<HTMLDivElement>;
  readonly ready: boolean;
}

/** The plain text box, or the host the rich editor mounts into. */
function BodyEditor({ plain, text, onText, host, ready }: BodyEditorProps) {
  if (plain) return <TextArea class="mail-plain-editor" label={t('mail.compose.body')} hideLabel rows={12} maxRows={40} value={text} onValue={onText} />;
  return (
    <div class="mail-editor" ref={host} style={composeStyle()}>
      {ready ? null : <span class="mail-editor-wait">{t('mail.compose.loadingEditor')}</span>}
    </div>
  );
}

function SignaturePreview({ signature }: Readonly<{ signature: Signature | null }>) {
  if (!signature) return null;
  return (
    <div class="mail-signature-preview" aria-label={t('mail.compose.signature')}>
      <span class="mail-signature-label">{t('mail.compose.signature')}</span>
      <pre class="mail-signature-text">{signature.text}</pre>
    </div>
  );
}

/** The quoted (or forwarded) message under the editor: show it, and whether it goes along. */
function QuoteBox({ quote, forward, include, onInclude }: Readonly<{ quote: Signature | null; forward: boolean; include: boolean; onInclude: () => void }>) {
  const [open, setOpen] = useState(false);
  if (!quote) return null;
  return (
    <div class="mail-quote-box">
      <button type="button" class="mail-quote-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
        {forward ? t('mail.compose.forwardedMessage') : t('mail.compose.quotedText')}
      </button>
      <label class="mail-quote-include">
        <input type="checkbox" class="checkbox checkbox-xs" checked={include} onChange={onInclude} />
        {t('mail.compose.includeQuote')}
      </label>
      {open ? <pre class="mail-quote-text">{quote.text}</pre> : null}
    </div>
  );
}

function UploadRow({ item, onRemove }: Readonly<{ item: Upload; onRemove: (item: Upload) => void }>) {
  const pending = !item.blobId && !item.error;
  return (
    <li class={cx('mail-upload', item.error && 'mail-upload-failed')}>
      <Icon name={fileIcon(item.type, item.name)} size={16} />
      <span class="mail-upload-name">{item.name}</span>
      <span class="mail-upload-size">{formatSize(item.size)}</span>
      {pending ? <progress class="progress progress-primary w-20" value={item.progress} max={1} aria-label={t('mail.compose.uploading', { name: item.name })} /> : null}
      {item.error ? <span class="text-error text-xs">{item.error}</span> : null}
      <IconButton icon="x" size="xs" label={t('mail.compose.removeAttachment', { name: item.name })} onClick={() => onRemove(item)} />
    </li>
  );
}

function UploadList({ uploads, onRemove }: Readonly<{ uploads: readonly Upload[]; onRemove: (item: Upload) => void }>) {
  if (!uploads.length) return null;
  return (
    <ul class="mail-uploads" aria-label={t('mail.compose.attachments')}>
      {uploads.map((item) => (
        <UploadRow key={item.key} item={item} onRemove={onRemove} />
      ))}
    </ul>
  );
}

/** Ctrl/⌘+Enter sends and Escape saves and closes, unless something inside (the editor, a menu) already took the key. */
function composerKeys(event: KeyboardEvent, send: () => void, close: () => void): void {
  if (event.defaultPrevented) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    send();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    close();
  }
}

function allowFileDrop(event: DragEvent): void {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
}

/** "Saving…", "Saved" or "Couldn't save", read out when it changes. */
function SavedState({ saved }: Readonly<{ saved: SaveState }>) {
  const key = SAVED_TEXT[saved];
  return (
    <span class="mail-composer-saved" aria-live="polite">
      {key ? t(key) : ''}
    </span>
  );
}

/** The identity: the one the original was sent to, else the first (kept while it's still one of the account's). */
function useIdentityChoice(identities: readonly Identity[], identityId: string | null, setIdentityId: (id: string | null) => void, initial: Initial | null): void {
  useEffect(() => {
    if (!identities.length || identities.some((item) => item.id === identityId)) return;
    setIdentityId(pickIdentity(identities, initial?.original ?? null)?.id ?? null);
  }, [identities, initial]);
}

/** Save unsaved changes when the composer goes away. */
function useSaveOnLeave(timer: { readonly current: ReturnType<typeof setTimeout> | undefined }, dirty: { readonly current: boolean }, save: { readonly current: () => Promise<string | null> }): void {
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (dirty.current) void save.current();
    },
    [],
  );
}

function makeSaver(account: string, drafts: string | null, sent: string | null, initial: Initial | null): DraftSaver | null {
  return drafts && initial ? new DraftSaver(account, { drafts, sent }, initial.draftId) : null;
}

/** Files dropped anywhere on the composer become attachments. */
function droppedFiles(event: DragEvent): File[] {
  const files = [...(event.dataTransfer?.files ?? [])];
  if (files.length) event.preventDefault();
  return files;
}

export interface ComposerProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly onClose: () => void;
}

export function Composer({ route, accounts, sets, onClose }: Readonly<ComposerProps>) {
  const phone = useBreakpoint() === 'phone';
  const me = useMe();
  const target = useMemo(() => readCompose(route.compose), [route.compose]);
  const primary = accounts.find((account) => account.isPrimary) ?? accounts[0];
  const [account, setAccount] = useState<string>(target?.account ?? route.account ?? primary?.id ?? '');
  const identities = useIdentities(account);
  const [identityId, setIdentityId] = useState<string | null>(null);
  const [to, setTo] = useState<readonly Recipient[]>([]);
  const [cc, setCc] = useState<readonly Recipient[]>([]);
  const [bcc, setBcc] = useState<readonly Recipient[]>([]);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState('');
  const [uploads, setUploads] = useState<readonly Upload[]>([]);
  const [plain, setPlain] = useState(() => getSetting<string>('mail.compose_format') === 'text');
  const [text, setText] = useState('');
  const [includeQuote, setIncludeQuote] = useState(true);
  const [withSignature, setWithSignature] = useState(() => getSetting<boolean>('mail.signature_auto') === true);
  const [receipt, setReceipt] = useState(() => getSetting<boolean>('mail.ask_receipt') === true);
  const [priority, setPriority] = useState<Priority>('normal');
  const [saved, setSaved] = useState<SaveState>('idle');
  const [sending, setSending] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const editorHost = useRef<HTMLDivElement>(null);
  const editor = useRef<MailEditor | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const saver = useRef<DraftSaver | null>(null);
  const dirty = useRef(false);
  // Set from the first click until the send is done: a second Send (a double click, two shortcuts) does nothing.
  const busy = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const imageParts = useRef(new Map<string, InlineImage>());
  // Saving goes through the latest render, so a timer or the close never saves stale fields.
  const saveLatest = useRef<() => Promise<string | null>>(() => Promise.resolve(null));
  const set = sets.get(account);
  const drafts = set?.byRole.get('drafts')?.id ?? null;
  const sent = set?.byRole.get('sent')?.id ?? null;
  const accountInfo = accounts.find((item) => item.id === account) ?? primary;
  const identity = identities.find((item) => item.id === identityId) ?? null;
  const signature = signatureOf(identity);
  const ownDomains = useMemo(() => domainsOf(identities), [identities]);

  // Before the editor: on leaving this runs first, while the editor's text is still there.
  useSaveOnLeave(timer, dirty, saveLatest);

  const { initial, failed } = useInitial(target, route.compose, route.account ?? primary?.id ?? '', (ready) => {
    setAccount(ready.account);
    setTo(ready.to);
    setCc(ready.cc);
    setBcc(ready.bcc);
    setShowCc(ready.cc.length > 0);
    setShowBcc(ready.bcc.length > 0);
    setSubject(ready.subject);
    setUploads(ready.attachments);
    setText(htmlToText(ready.html));
    setIdentityId(ready.identityId);
    dirty.current = false;
  });

  useIdentityChoice(identities, identityId, setIdentityId, initial);

  // The draft saver, once the Drafts folder is known.
  useEffect(() => {
    saver.current = makeSaver(account, drafts, sent, initial) ?? saver.current;
  }, [account, drafts, initial]);

  const editorReady = useEditor(editorHost, editor, initial, plain, {
    onChange: changed,
    onImage: inlineImage,
    onFiles: addFiles,
    onSubmit: () => void send(null),
    focus: to.length > 0 && target?.mode !== 'forward',
  });
  useReplyPresence(target, accounts);

  function changed(): void {
    dirty.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveLatest.current(), AUTOSAVE_MS);
  }

  function buildDraft(): Draft {
    const body = assembleBody({ plain, text, editor: editor.current, signature: withSignature ? signature : null, quote: includeQuote ? (initial?.quote ?? null) : null, images: imageParts.current });
    const from = fromFor(identity, me);
    return {
      from,
      sender: onBehalfOf(accountInfo, from, me),
      to,
      cc,
      bcc: [...bcc, ...(identity?.bcc ?? []).map(asRecipient)],
      replyTo: (identity?.replyTo ?? []).map(asRecipient),
      subject,
      html: body.html,
      text: body.text,
      attachments: [...uploadParts(uploads), ...body.inline],
      inReplyTo: initial?.inReplyTo ?? [],
      references: initial?.references ?? [],
      receipt,
      priority,
    };
  }

  async function saveNow(): Promise<string | null> {
    if (!saver.current) return null;
    dirty.current = false;
    setSaved('saving');
    try {
      const id = await saver.current.save(buildDraft(), t('mail.compose.savingDraft'));
      setSaved('saved');
      return id;
    } catch {
      setSaved('failed');
      return null;
    }
  }
  saveLatest.current = saveNow;

  async function inlineImage(file: File): Promise<string | null> {
    try {
      const result = await getEngine().upload(account, file);
      const url = URL.createObjectURL(file);
      const cid = `${crypto.randomUUID()}@aird`;
      imageParts.current.set(url, { blobId: result.blobId, cid, type: result.type || file.type, name: file.name, size: result.size });
      changed();
      return url;
    } catch {
      toast({ message: t('mail.compose.imageFailed', { name: file.name }), tone: 'error' });
      return null;
    }
  }

  function addFiles(files: readonly File[]): void {
    const limit = accountInfo?.maxSizeAttachmentsPerEmail ?? 50_000_000;
    let total = uploads.reduce((sum, item) => sum + item.size, 0);
    for (const file of files) {
      if (total + file.size > limit) {
        toast({ message: t('mail.compose.tooLarge', { name: file.name, limit: formatSize(limit) }), tone: 'error' });
        continue;
      }
      total += file.size;
      startUpload(account, file, setUploads, changed);
    }
  }

  async function checks(): Promise<boolean> {
    const recipients = [...to, ...cc, ...bcc];
    const problem = sendBlocker(recipients.length, uploads);
    if (problem) {
      toast({ message: t(problem.key), tone: problem.tone });
      return false;
    }
    const body = plain ? text : (editor.current?.getText() ?? '');
    return confirmAll(sendQuestions({ recipients, subject, body, uploads, ownDomains }));
  }

  async function send(sendAt: number | null, remindDays?: number): Promise<void> {
    const blocked = cannotSend(accountInfo, identity);
    if (blocked) toast({ message: t(blocked), tone: 'error' });
    if (blocked || busy.current || !identity || !accountInfo) return;
    busy.current = true;
    try {
      if (await checks()) await deliver(accountInfo, identity, sendAt, remindDays);
    } finally {
      busy.current = false;
    }
  }

  async function deliver(from: MailAccount, as: Identity, sendAt: number | null, remindDays: number | undefined): Promise<void> {
    setSending(true);
    clearTimeout(timer.current);
    try {
      const draft = buildDraft();
      const emailId = await saver.current?.save(draft, t('mail.compose.savingDraft'));
      if (!emailId || !drafts) throw new Error(t('mail.compose.saveFailed'));
      const label = t('mail.compose.sendingLabel', { subject: subject || t('mail.list.noSubject') });
      const undoSeconds = Math.max(0, getSetting<number>('mail.undo_send') ?? 10);
      const result = await sendDraft({ account, identityId: as.id, emailId, draft, boxes: { drafts, sent }, undoSeconds, serverHold: from.maxDelayedSend, sendAt, label });
      dirty.current = false;
      rememberRecipients([...to, ...cc, ...bcc]);
      markOriginal(account, set, target?.mode, initial?.original ?? null, label);
      if (remindDays) void followUp(account, emailId, Date.now() + remindDays * 86_400_000).catch(() => toast({ message: t('mail.compose.reminderFailed'), tone: 'warning' }));
      announceSent(sendAt, undoSeconds, async () => {
        await result.undo();
        go(route, { compose: `draft:${account}:${emailId}` });
      });
      saver.current = null;
      onClose();
    } catch (error) {
      toast({ message: t('mail.compose.sendFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
    } finally {
      setSending(false);
    }
  }

  async function discard(): Promise<void> {
    clearTimeout(timer.current);
    dirty.current = false;
    const handle = await saver.current?.discard(t('mail.compose.discarded'));
    saver.current = null;
    onClose();
    toast({ message: t('mail.compose.discarded'), tone: 'info', ...(handle ? { undo: () => handle.undo() } : {}) });
  }

  function insertTemplate(chosen: Template): void {
    const template = fillTemplate(chosen, templateFields(to[0], identity, me));
    if (template.identityId && identities.some((item) => item.id === template.identityId)) setIdentityId(template.identityId);
    if (template.subject && !subject) setSubject(template.subject);
    if (template.to && !to.length) setTo(parseRecipientsSafe(template.to));
    if (template.cc) {
      setCc(parseRecipientsSafe(template.cc));
      setShowCc(true);
    }
    if (plain) setText((old) => `${old}${old ? '\n' : ''}${htmlToText(template.html)}`);
    else editor.current?.insertHTML(template.html);
    markTemplateUsed(chosen.id);
    changed();
  }

  /** A field's change, then the autosave. */
  const edit =
    <T,>(apply: (value: T) => void) =>
    (value: T) => {
      apply(value);
      changed();
    };
  const close = () => void saveNow().finally(onClose);

  if (!target) return null;
  if (failed) {
    return (
      <div class="mail-composer">
        <p class="p-4">{t('mail.compose.loadFailed')}</p>
        <Button onClick={onClose}>{t('mail.compose.close')}</Button>
      </div>
    );
  }

  const title = t(TITLES[target.mode] ?? 'mail.compose.newTitle');
  const ccField = showCc ? <Recipients label={t('mail.compose.cc')} value={cc} onChange={edit(setCc)} ownDomains={ownDomains} /> : null;
  const bccField = showBcc ? <Recipients label={t('mail.compose.bcc')} value={bcc} onChange={edit(setBcc)} ownDomains={ownDomains} /> : null;
  const liveEditor = editorReady ? editor.current : null;
  const shownSignature = withSignature ? signature : null;
  const options = optionsMenu({
    plain,
    withSignature,
    hasSignature: !!signature,
    receipt,
    priority,
    onPlain: () => setPlain(!plain),
    onSignature: () => setWithSignature(!withSignature),
    onReceipt: () => setReceipt(!receipt),
    onPriority: setPriority,
    onTemplate: insertTemplate,
    onSaveTemplate: () => saveAsTemplate(subject, plain ? escapeHtml(text).replace(/\n/g, '<br>') : (editor.current?.getHTML() ?? '')),
    onDiscard: () => void discard(),
  });

  return (
    <section
      class={cx('mail-composer', phone && 'mail-composer-phone')}
      aria-label={title}
      onDragOver={allowFileDrop}
      onDrop={(event) => addFiles(droppedFiles(event))}
      onKeyDown={(event) => composerKeys(event, () => void send(null), close)}
    >
      <header class="mail-composer-head">
        <h2 class="mail-composer-title">{title}</h2>
        <SavedState saved={saved} />
        <IconButton icon="x" label={t('mail.compose.close')} onClick={close} />
      </header>
      {initial ? (
        <div class="mail-composer-body">
          <OthersReplying target={target} />
          <FromField
            account={account}
            identityId={identityId}
            accounts={accounts}
            identities={identities}
            onPick={(nextAccount, nextIdentity) => {
              setAccount(nextAccount);
              setIdentityId(nextIdentity);
              changed();
            }}
          />
          <Recipients
            label={t('mail.compose.to')}
            value={to}
            onChange={edit(setTo)}
            ownDomains={ownDomains}
            autoFocus={!to.length}
            trailing={<CcToggles showCc={showCc} showBcc={showBcc} onCc={() => setShowCc(true)} onBcc={() => setShowBcc(true)} />}
          />
          {ccField}
          {bccField}
          <TextField class="mail-subject-field" label={t('mail.compose.subject')} hideLabel placeholder={t('mail.compose.subject')} value={subject} onValue={edit(setSubject)} />
          <FormatBar hidden={plain} editor={liveEditor} />
          <BodyEditor plain={plain} text={text} onText={edit(setText)} host={editorHost} ready={editorReady} />
          <SignaturePreview signature={shownSignature} />
          <QuoteBox quote={initial.quote} forward={target.mode === 'forward'} include={includeQuote} onInclude={() => setIncludeQuote(!includeQuote)} />
          <UploadList
            uploads={uploads}
            onRemove={(item) => {
              item.abort?.();
              setUploads((old) => old.filter((one) => one.key !== item.key));
              changed();
            }}
          />
        </div>
      ) : (
        <div class="p-6">
          <Spinner label={t('mail.compose.loading')} />
        </div>
      )}
      <footer class="mail-composer-foot">
        <div class="join">
          <Button variant="primary" class="join-item" icon="send" busy={sending} disabled={!initial} onClick={() => send(null)}>
            {t('mail.compose.send')}
          </Button>
          <MenuButton icon="chevron-down" variant="primary" class="join-item" label={t('mail.later.menu')} entries={laterMenu((at, days) => void send(at, days), () => setLaterOpen(true))} disabled={!initial || sending} />
        </div>
        <input
          ref={fileInput}
          type="file"
          multiple
          class="hidden"
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            addFiles(files);
          }}
        />
        <IconButton icon="paperclip" label={t('mail.compose.attach')} onClick={() => fileInput.current?.click()} />
        <IconButton icon="hard-drive" label={t('mail.compose.attachFromFiles')} onClick={() => setFilesOpen(true)} />
        <MenuButton icon="more-vertical" label={t('mail.compose.options')} entries={options} />
        <span class="flex-1" />
        <IconButton icon="trash" label={t('mail.compose.discard')} onClick={() => void discard()} />
      </footer>
      <LaterDialog
        open={laterOpen}
        onClose={() => setLaterOpen(false)}
        onPick={(at) => {
          setLaterOpen(false);
          void send(at);
        }}
      />
      <FilesPicker
        open={filesOpen}
        account={account}
        onClose={() => setFilesOpen(false)}
        onAttached={(parts: readonly MailFileAttached[]) => {
          setUploads((old) => [...old, ...parts.map((part) => ({ key: part.blobId, name: part.name, type: part.type, size: part.size, blobId: part.blobId, progress: 1, error: null }))]);
          changed();
        }}
      />
    </section>
  );
}

/** "Ana <ana@example.com>", '"Ana" <ana@example.com>' or a bare address. */
function recipientOf(item: string): Recipient {
  const open = item.lastIndexOf('<');
  if (open < 0 || !item.endsWith('>') || item.length - open < 3) return { email: item };
  const name = item.slice(0, open).trim().replace(/^"/, '').replace(/"$/, '');
  return { ...(name ? { name } : {}), email: item.slice(open + 1, -1).trim() };
}

function parseRecipientsSafe(text: string): Recipient[] {
  return text
    .split(/[,;]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map(recipientOf);
}
