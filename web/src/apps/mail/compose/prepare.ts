// What a composer starts with, for each way of opening it: a new message, a
// reply (who to, Re:, the quote), a forward (inline, or the messages as
// attachments), a redirect, a message edited as new, a draft continued (its
// signature, footer and quote taken back off, and its From, priority and
// receipt as they were) or a mailto: link.
import { t } from '@shell';
import { loadBody, escapeHtml, htmlToText } from '../data/bodies';
import { encryptedFiles, openedChipTitles } from '../e2ee/hooks';
import { loadRecords } from '../data/load';
import { DETAIL_PROPS } from '../data/props';
import { whereOf, type Email, type EmailBodyPart } from '../data/types';
import { fullTime } from '../list/MailRow';
import { downloadUrl } from '../reader/attachments-data';
import { importance, receiptTo } from '../reader/headers';
import type { ComposeTarget } from '../state/compose-route';
import { splitDraft, textToParagraphs, type InlineImage, type Signature } from './body';
import { attribution, forwardHeaderHtml, forwardSubject, parseMailto, quoteHtml, quoteText, replyAddresses, replySubject, replyThreading, type Recipient } from './model';
import { plural } from '../i18n';

export interface Upload {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly blobId: string | null;
  readonly progress: number;
  readonly error: string | null;
  readonly cid?: string;
  readonly abort?: () => void;
  /** Uploaded to go into Files and be sent as a share link, not attached. */
  readonly asLink?: boolean;
}

export type Priority = 'high' | 'normal' | 'low';

export interface Initial {
  readonly account: string;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  readonly subject: string;
  /** The editable part, as HTML. */
  readonly html: string;
  /** The editable part as text (a plain-text draft keeps its own). */
  readonly text: string;
  /** Plain text or not; null: the setting decides (drafts keep their own). */
  readonly plain: boolean | null;
  /** Quoted original or forwarded message, kept below the editor. */
  readonly quote: Signature | null;
  readonly attachments: readonly Upload[];
  /** Pictures in the body, by the URL the editor shows them at. */
  readonly images: ReadonlyMap<string, InlineImage>;
  readonly inReplyTo: readonly string[];
  readonly references: readonly string[];
  /** The message replied to, forwarded or redirected (a draft: the draft). */
  readonly original: Email | null;
  /** Every message forwarded as an attachment. */
  readonly originals: readonly Email[];
  readonly draftId: string | null;
  /** A draft's From address. */
  readonly fromEmail: string | null;
  readonly priority: Priority;
  /** Ask for a read receipt; null: the setting decides. */
  readonly receipt: boolean | null;
  /** Add the signature; null: the setting decides. */
  readonly signature: boolean | null;
  /** Add the company footer (a continued draft may hold it already). */
  readonly footer: boolean;
}

export const EMPTY: Initial = {
  account: '',
  to: [],
  cc: [],
  bcc: [],
  subject: '',
  html: '',
  text: '',
  plain: null,
  quote: null,
  attachments: [],
  images: new Map(),
  inReplyTo: [],
  references: [],
  original: null,
  originals: [],
  draftId: null,
  fromEmail: null,
  priority: 'normal',
  receipt: null,
  signature: null,
  footer: true,
};

function addresses(list: Email['to']): Recipient[] {
  return (list ?? []).map((address) => (address.name ? { name: address.name, email: address.email } : { email: address.email }));
}

async function loadOriginals(account: string, ids: readonly string[]): Promise<Email[]> {
  const records = await loadRecords<Email>(whereOf(account, 'Email'), ids, DETAIL_PROPS);
  return ids.map((id) => records.get(id)).filter((email): email is Email => !!email);
}

const bareCid = (cid: string) => cid.replace(/^<|>$/g, '');

/** A message's files, ready to send again; pictures in the body keep their cid. */
function filesOf(original: Email): Upload[] {
  return (original.attachments ?? [])
    .filter((part) => part.blobId)
    .map((part) => ({ key: part.blobId ?? '', name: part.name ?? 'attachment', type: part.type ?? 'application/octet-stream', size: part.size ?? 0, blobId: part.blobId ?? null, progress: 1, error: null, ...(part.cid && part.disposition === 'inline' ? { cid: bareCid(part.cid) } : {}) }));
}

/** filesOf, but an encrypted message's files are the ones inside it (e2ee/reattach). */
async function filesFor(account: string, original: Email): Promise<Upload[]> {
  return (await encryptedFiles(account, original)) ?? filesOf(original);
}

/** Pictures shown in a message's body (cid: references) as links the editor can show, and the files left. */
function bodyImages(account: string, html: string, parts: readonly EmailBodyPart[]): { html: string; images: Map<string, InlineImage>; used: Set<string> } {
  const images = new Map<string, InlineImage>();
  const used = new Set<string>();
  let out = html;
  for (const part of parts) {
    const cid = part.cid ? bareCid(part.cid) : '';
    if (!cid || !part.blobId || !out.includes(`cid:${cid}`)) continue;
    const url = downloadUrl(account, part.blobId, part.name ?? 'image');
    out = out.split(`cid:${cid}`).join(url);
    images.set(url, { blobId: part.blobId, cid, type: part.type ?? 'image/png', name: part.name ?? 'image', size: part.size ?? 0 });
    used.add(part.blobId);
  }
  return { html: out, images, used };
}

/** A safe file name for a forwarded message. */
function emlName(subject: string | null | undefined): string {
  const clean = (subject ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${clean || t('mail.list.noSubject')}.eml`;
}

/** Continuing a draft: what was written, without what the composer adds again. */
async function continueDraft(account: string, draft: Email): Promise<Initial> {
  const body = await loadBody(account, draft.id).catch(() => null);
  const files = await filesFor(account, draft);
  const base: Initial = { ...EMPTY, account, to: addresses(draft.to), cc: addresses(draft.cc), bcc: addresses(draft.bcc), subject: draft.subject ?? '', inReplyTo: draft.inReplyTo ?? [], references: draft.references ?? [], draftId: draft.id, original: draft, fromEmail: draft.from?.[0]?.email ?? null, priority: importance(draft) ?? 'normal', receipt: receiptTo(draft) !== null };
  if (!body?.rich) {
    // A plain-text draft holds its signature and footer as text: keep them as they are, and add none.
    return { ...base, plain: true, text: body?.text ?? '', html: textToParagraphs(body?.text ?? ''), attachments: files, signature: false, footer: false };
  }
  const parts = splitDraft(body.html);
  const pictures = bodyImages(account, parts.own, draft.attachments ?? []);
  return {
    ...base,
    plain: false,
    // End-to-end chips are saved without their titles: opened again here (e2ee/draftchips).
    html: await openedChipTitles(pictures.html),
    text: htmlToText(parts.own),
    quote: parts.quote,
    images: pictures.images,
    attachments: files.filter((file) => !file.blobId || !pictures.used.has(file.blobId)),
    signature: parts.signature,
    footer: parts.footer,
  };
}

async function editAsNew(account: string, original: Email): Promise<Initial> {
  const body = await loadBody(account, original.id).catch(() => null);
  const pictures = bodyImages(account, body?.html ?? '', original.attachments ?? []);
  return { ...EMPTY, account, to: addresses(original.to), cc: addresses(original.cc), bcc: addresses(original.bcc), subject: original.subject ?? '', html: pictures.html, text: body?.text ?? '', images: pictures.images, attachments: (await filesFor(account, original)).filter((file) => !file.blobId || !pictures.used.has(file.blobId)) };
}

async function forwardInline(account: string, original: Email, whenText: string): Promise<Initial> {
  const body = await loadBody(account, original.id).catch(() => null);
  const header = forwardHeaderHtml(original, whenText, {
    title: t('mail.compose.forwarded'),
    from: t('mail.details.from'),
    date: t('mail.details.date'),
    subject: t('mail.details.subject'),
    to: t('mail.details.to'),
    cc: t('mail.details.cc'),
  });
  return { ...EMPTY, account, subject: forwardSubject(original.subject), quote: { html: `${header}${body?.html ?? ''}`, text: `${htmlToText(header)}\n${body?.text ?? ''}` }, attachments: await filesFor(account, original), original };
}

/** Forward as attachments: each message as its own .eml file. */
function forwardAttached(account: string, originals: readonly Email[]): Initial {
  const first = originals[0] ?? null;
  const attachments: Upload[] = originals.flatMap((email) => (email.blobId ? [{ key: email.blobId, name: emlName(email.subject), type: 'message/rfc822', size: email.size ?? 0, blobId: email.blobId, progress: 1, error: null }] : []));
  const subject = originals.length > 1 ? `${forwardSubject(first?.subject)} ${plural('mail.compose.andMore', originals.length - 1)}` : forwardSubject(first?.subject);
  return { ...EMPTY, account, subject, attachments, original: first, originals };
}

async function reply(account: string, original: Email, whenText: string, all: boolean, me: ReadonlySet<string>): Promise<Initial> {
  const body = await loadBody(account, original.id).catch(() => null);
  const who = replyAddresses(original, me, all);
  const intro = attribution(original, whenText, (when, from) => t('mail.compose.attribution', { when, from }));
  const threading = replyThreading(original);
  return {
    ...EMPTY,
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

export async function prepare(target: ComposeTarget, fallbackAccount: string, me: ReadonlySet<string>): Promise<Initial> {
  const empty: Initial = { ...EMPTY, account: fallbackAccount };
  if (target.mode === 'new') return empty;
  if (target.mode === 'mailto') {
    const fields = parseMailto(target.mailto ?? '');
    const html = fields.body ? textToParagraphs(fields.body) : '';
    return { ...empty, to: fields.to, cc: fields.cc, bcc: fields.bcc, subject: fields.subject, html, text: fields.body, inReplyTo: fields.inReplyTo ? [fields.inReplyTo] : [] };
  }
  const account = target.account ?? fallbackAccount;
  const originals = await loadOriginals(account, target.emailIds.length ? target.emailIds : [target.emailId ?? '']);
  const original = originals[0];
  if (!original) return { ...empty, account };
  const when = original.sentAt ?? original.receivedAt;
  const whenText = when ? fullTime(Date.parse(when)) : '';
  switch (target.mode) {
    case 'draft':
      return continueDraft(account, original);
    case 'editAsNew':
      return editAsNew(account, original);
    case 'attach':
      return forwardAttached(account, originals);
    case 'forward':
      return forwardInline(account, original, whenText);
    case 'redirect':
      return { ...empty, account, subject: original.subject ?? '', original, signature: false, footer: false };
    default:
      return reply(account, original, whenText, target.mode === 'replyAll', me);
  }
}
