// The composer's rules, without a screen: who a reply goes to, subject
// prefixes, the quoted original, forwarding, mailto: links, recipients typed
// as text, and the checks before sending.
import { escapeHtml } from '../data/bodies';
import type { Email, EmailAddress, Identity } from '../data/types';

export interface Recipient {
  readonly name?: string;
  readonly email: string;
}

/** Characters an address can't have (quoted local parts are not taken). */
const NOT_IN_ADDRESS = /[\s@<>(),;:"]/;

export function isAddress(text: string): boolean {
  const parts = text.trim().split('@');
  if (parts.length !== 2) return false;
  const [local = '', domain = ''] = parts;
  // The domain needs a dot with something on either side of it.
  return local !== '' && !NOT_IN_ADDRESS.test(local) && !NOT_IN_ADDRESS.test(domain) && domain.slice(1, -1).includes('.');
}

/**
 * "Name <address>": the text before the < that opens the address, and what is
 * between it and the > that ends the text. The address can't hold a > (so it
 * opens after the last other one), and the name can't run over a line.
 */
function angleAddress(item: string): { name: string; email: string } | null {
  if (!item.endsWith('>')) return null;
  const close = item.length - 1;
  const open = item.indexOf('<', item.lastIndexOf('>', close - 1) + 1);
  if (open < 0 || open > close - 2) return null;
  const name = item.slice(0, open);
  if (/[\n\r\u2028\u2029]/.test(name)) return null;
  return { name, email: item.slice(open + 1, close) };
}

/** "Ana <ana@x.org>, ravi@y.org; \"Doe, J\" <j@z>" → recipients (bad ones skipped). */
export function parseRecipients(text: string): Recipient[] {
  const out: Recipient[] = [];
  let quoted = false;
  let angle = false;
  let current = '';
  const flush = () => {
    const item = current.trim();
    current = '';
    if (!item) return;
    const match = angleAddress(item);
    if (match) {
      const email = match.email.trim();
      const name = match.name.trim().replace(/^"|"$/g, '').trim();
      if (isAddress(email)) out.push(name ? { name, email } : { email });
      return;
    }
    if (isAddress(item)) out.push({ email: item });
  };
  for (const char of text) {
    if (char === '"' && !angle) quoted = !quoted;
    else if (char === '<' && !quoted) angle = true;
    else if (char === '>' && !quoted) angle = false;
    if ((char === ',' || char === ';' || char === '\n') && !quoted && !angle) flush();
    else current += char;
  }
  flush();
  return out;
}

export function formatRecipient(recipient: Recipient): string {
  if (!recipient.name) return recipient.email;
  const name = /[",;<>@]/.test(recipient.name) ? `"${recipient.name.replace(/"/g, "'")}"` : recipient.name;
  return `${name} <${recipient.email}>`;
}

const lower = (address: { email: string }) => address.email.trim().toLowerCase();

function unique(list: readonly Recipient[], skip: ReadonlySet<string>): Recipient[] {
  const seen = new Set(skip);
  const out: Recipient[] = [];
  for (const item of list) {
    const key = lower(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.name ? { name: item.name, email: item.email } : { email: item.email });
  }
  return out;
}

const plainAddresses = (list: readonly EmailAddress[] | null | undefined): Recipient[] =>
  (list ?? []).map((address) => (address.name ? { name: address.name, email: address.email } : { email: address.email }));

export interface ReplyAddresses {
  readonly to: Recipient[];
  readonly cc: Recipient[];
}

/**
 * Who a reply goes to. Reply: Reply-To, else From; replying to my own sent
 * message goes to its recipients. Reply all adds To and Cc, minus me.
 */
export function replyAddresses(original: Email, me: ReadonlySet<string>, all: boolean): ReplyAddresses {
  const from = plainAddresses(original.from);
  const replyTo = plainAddresses(original.replyTo);
  const mine = from.some((address) => me.has(lower(address)));
  let to: Recipient[];
  if (mine) to = plainAddresses(original.to);
  else to = replyTo.length ? replyTo : from;
  to = unique(to, mine ? new Set() : me);
  if (!all) return { to: to.length ? to : unique(plainAddresses(original.to), me), cc: [] };
  const skip = new Set([...me, ...to.map(lower)]);
  const cc = unique([...(mine ? [] : plainAddresses(original.to)), ...plainAddresses(original.cc)], skip);
  return { to, cc };
}

/** One subject prefix: a word, maybe a count ("Re[2]"), and a colon. */
const PREFIX = /^\s*([a-z]+)\s*(?:\[\d+\]\s*)?:\s*/i;
/** "Re" in the languages mail apps write it in. */
const REPLY_WORDS: ReadonlySet<string> = new Set(['re', 'aw', 'sv', 'antw', 'vs', 'ref', 'r', 'res', 'rif', 'odp', 'tr', 'wg']);
const FORWARD_WORDS: ReadonlySet<string> = new Set(['fwd', 'fw', 'wg', 'tr', 'rv', 'enc', 'i']);

/** The subject without the run of prefixes it starts with ("Re: AW: …"), counting only these words. */
function stripPrefixes(subject: string, words: ReadonlySet<string>): string {
  let rest = subject;
  let match = PREFIX.exec(rest);
  while (match && words.has((match[1] ?? '').toLowerCase())) {
    rest = rest.slice(match[0].length);
    match = PREFIX.exec(rest);
  }
  return rest;
}

export function replySubject(subject: string | null | undefined): string {
  const base = stripPrefixes(subject ?? '', REPLY_WORDS).trim();
  return `Re: ${base}`;
}

export function forwardSubject(subject: string | null | undefined): string {
  const base = stripPrefixes(stripPrefixes(subject ?? '', FORWARD_WORDS), REPLY_WORDS).trim();
  return `Fwd: ${base}`;
}

/** References for a reply: the original's references plus its Message-ID (RFC 5322 §3.6.4). */
export function replyThreading(original: Email): { inReplyTo: string[]; references: string[] } {
  const ids = original.messageId ?? [];
  const references = [...(original.references ?? (original.inReplyTo ?? [])), ...ids];
  return { inReplyTo: [...ids], references: [...new Set(references)].slice(-30) };
}

/** "Ana Lima <ana@x.org>", or the address alone when there is no name. */
const nameAndAddress = (address: EmailAddress) => (address.name ? `${address.name} <${address.email}>` : address.email);

export function attribution(original: Email, when: string): string {
  const from = original.from?.[0];
  const who = from ? nameAndAddress(from) : '';
  return `On ${when}, ${who} wrote:`;
}

/** The original quoted under a reply. */
export function quoteHtml(original: Email, bodyHtml: string, intro: string): string {
  return `<p>${escapeHtml(intro)}</p><blockquote type="cite">${bodyHtml}</blockquote>`;
}

export function quoteText(bodyText: string, intro: string): string {
  return `${intro}\n${bodyText
    .split(/\r?\n/)
    .map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`))
    .join('\n')}`;
}

export function forwardHeaderHtml(original: Email, when: string, labels: { title: string; from: string; date: string; subject: string; to: string; cc: string }): string {
  const who = (list: readonly EmailAddress[] | null | undefined) => (list ?? []).map((address) => escapeHtml(nameAndAddress(address))).join(', ');
  const rows: [string, string][] = [
    [labels.from, who(original.from)],
    [labels.date, escapeHtml(when)],
    [labels.subject, escapeHtml(original.subject ?? '')],
    [labels.to, who(original.to)],
    [labels.cc, who(original.cc)],
  ];
  return `<p>---------- ${escapeHtml(labels.title)} ----------<br>${rows
    .filter(([, value]) => value)
    .map(([label, value]) => `${escapeHtml(label)}: ${value}`)
    .join('<br>')}</p>`;
}

export interface MailtoFields {
  readonly to: Recipient[];
  readonly cc: Recipient[];
  readonly bcc: Recipient[];
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo: string | null;
}

/** mailto:a@b?cc=…&subject=…&body=… (RFC 6068). */
export function parseMailto(uri: string): MailtoFields {
  const rest = uri.replace(/^mailto:/i, '');
  const [path = '', query = ''] = rest.split('?', 2);
  const params = new URLSearchParams(query);
  const decode = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const get = (name: string) => [...params.entries()].filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
  return {
    to: [...parseRecipients(decode(path)), ...get('to').flatMap(parseRecipients)],
    cc: get('cc').flatMap(parseRecipients),
    bcc: get('bcc').flatMap(parseRecipients),
    subject: get('subject')[0] ?? '',
    body: get('body')[0] ?? '',
    inReplyTo: get('in-reply-to')[0] ?? null,
  };
}

const ATTACH_WORDS = /\b(?:attach(?:ed|ing|ment|ments)?|enclosed|see the file|find the file|PFA)\b|अनुलग्न|संलग्न|இணைப்பு|అటాచ్|ಲಗತ್ತಿಸ/i;

/** The text says something is attached (quoted history doesn't count). */
export function mentionsAttachment(text: string): boolean {
  const own = text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('>'))
    .join('\n')
    .split(/\nOn .{4,120} wrote:\n/)[0];
  return ATTACH_WORDS.test(own ?? '');
}

/** Recipients outside the sender's own domain(s). */
export function externalRecipients(recipients: readonly Recipient[], ownDomains: ReadonlySet<string>): Recipient[] {
  return recipients.filter((recipient) => !ownDomains.has(recipient.email.split('@')[1]?.toLowerCase() ?? ''));
}

/** The identity to send from: the one the message was sent to, else the account's first. */
export function pickIdentity(identities: readonly Identity[], original: Email | null, preferred?: string | null): Identity | null {
  if (preferred) {
    const chosen = identities.find((identity) => identity.id === preferred);
    if (chosen) return chosen;
  }
  if (original) {
    const addressed = new Set([...(original.to ?? []), ...(original.cc ?? []), ...(original.bcc ?? [])].map(lower));
    const match = identities.find((identity) => addressed.has((identity.email ?? '').toLowerCase()));
    if (match) return match;
    const domains = new Set([...addressed].map((email) => email.split('@')[1]));
    const wildcard = identities.find((identity) => identity.email?.startsWith('*@') && domains.has(identity.email.slice(2).toLowerCase()));
    if (wildcard) return wildcard;
  }
  return identities[0] ?? null;
}

export interface Part {
  readonly blobId: string;
  readonly type: string;
  readonly name: string;
  readonly size: number;
  /** Inline images in the body carry a cid. */
  readonly cid?: string;
}

export interface Draft {
  readonly from: Recipient;
  /** Sending for someone else (a shared mailbox): the person really sending. */
  readonly sender: Recipient | null;
  readonly to: readonly Recipient[];
  readonly cc: readonly Recipient[];
  readonly bcc: readonly Recipient[];
  readonly replyTo: readonly Recipient[];
  readonly subject: string;
  readonly html: string | null;
  readonly text: string;
  readonly attachments: readonly Part[];
  readonly inReplyTo: readonly string[];
  readonly references: readonly string[];
  readonly receipt: boolean;
  readonly priority: 'high' | 'normal' | 'low';
}

/** The Email/set create object for a draft (multipart/alternative when there's HTML). */
export function emailObject(draft: Draft, mailboxId: string, keywords: Readonly<Record<string, boolean>>): Record<string, unknown> {
  const inline = draft.attachments.filter((part) => part.cid);
  const files = draft.attachments.filter((part) => !part.cid);
  const textPart = { partId: 'text', type: 'text/plain' };
  const htmlPart = { partId: 'html', type: 'text/html' };
  const object: Record<string, unknown> = {
    mailboxIds: { [mailboxId]: true },
    keywords,
    from: [draft.from],
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    subject: draft.subject,
    bodyValues: { text: { value: draft.text }, ...(draft.html !== null ? { html: { value: draft.html } } : {}) },
    textBody: [textPart],
    htmlBody: draft.html !== null ? [htmlPart, ...inline.map((part) => ({ blobId: part.blobId, type: part.type, name: part.name, disposition: 'inline', cid: part.cid }))] : [textPart],
    attachments: files.map((part) => ({ blobId: part.blobId, type: part.type, name: part.name, disposition: 'attachment' })),
  };
  if (draft.sender) object.sender = [draft.sender];
  if (draft.replyTo.length) object.replyTo = draft.replyTo;
  if (draft.inReplyTo.length) object.inReplyTo = draft.inReplyTo;
  if (draft.references.length) object.references = draft.references;
  if (draft.receipt) object['header:Disposition-Notification-To:asAddresses'] = [draft.from];
  if (draft.priority !== 'normal') {
    object['header:Importance:asText'] = draft.priority === 'high' ? 'High' : 'Low';
    object['header:X-Priority:asText'] = draft.priority === 'high' ? '1' : '5';
  }
  return object;
}

/** Everyone the message goes to, for the SMTP envelope. */
export function envelopeRecipients(draft: Draft): string[] {
  return [...new Set([...draft.to, ...draft.cc, ...draft.bcc].map((recipient) => recipient.email.trim()))];
}
