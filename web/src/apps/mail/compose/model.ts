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

/** An address without its +tag: "ana+news@x.org" → "ana@x.org" (lower case). */
export function baseAddress(email: string): string {
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at < 0) return clean;
  const local = clean.slice(0, at);
  const plus = local.indexOf('+');
  return plus > 0 ? `${local.slice(0, plus)}@${clean.slice(at + 1)}` : clean;
}

/** The +tag of an address ("news" in "ana+news@x.org"), or null. */
export function plusTag(email: string): string | null {
  const local = email.slice(0, Math.max(0, email.lastIndexOf('@')));
  const plus = local.indexOf('+');
  return plus > 0 && plus < local.length - 1 ? local.slice(plus + 1) : null;
}

/** "ana@x.org" with the tag "news": "ana+news@x.org" (no tag: as it is). */
export function withPlusTag(email: string, tag: string | null): string {
  const at = email.lastIndexOf('@');
  if (!tag || at < 0) return email;
  const local = email.slice(0, at);
  const plus = local.indexOf('+');
  return `${plus > 0 ? local.slice(0, plus) : local}+${tag}${email.slice(at)}`;
}

/** A +tag as one may type it: letters, digits, . _ - only. */
export function cleanTag(text: string): string {
  return text
    .trim()
    .replace(/^\+/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .split('-')
    .filter(Boolean)
    .join('-')
    .slice(0, 40);
}

/** Mine: one of my addresses, also with a +tag ("ana+news@x.org" when I'm ana@x.org). */
function ownTest(me: ReadonlySet<string>): (address: { email: string }) => boolean {
  const bases = new Set([...me].map(baseAddress));
  return (address) => me.has(lower(address)) || bases.has(baseAddress(address.email));
}

function unique(list: readonly Recipient[], skip: ReadonlySet<string>, skipAlso: (address: { email: string }) => boolean = () => false): Recipient[] {
  const seen = new Set(skip);
  const out: Recipient[] = [];
  for (const item of list) {
    const key = lower(item);
    if (seen.has(key) || skipAlso(item)) continue;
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
  const isMine = ownTest(me);
  const from = plainAddresses(original.from);
  const replyTo = plainAddresses(original.replyTo);
  const mine = from.some(isMine);
  let to: Recipient[];
  if (mine) to = plainAddresses(original.to);
  else to = replyTo.length ? replyTo : from;
  to = mine ? unique(to, new Set()) : unique(to, me, isMine);
  if (!all) return { to: to.length ? to : unique(plainAddresses(original.to), me, isMine), cc: [] };
  const skip = new Set([...me, ...to.map(lower)]);
  const cc = unique([...(mine ? [] : plainAddresses(original.to)), ...plainAddresses(original.cc)], skip, isMine);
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

/** "On <when>, <who> wrote:", in the words `format` gives (the person's language). */
export function attribution(original: Email, when: string, format: (when: string, who: string) => string = (at, who) => `On ${at}, ${who} wrote:`): string {
  const from = original.from?.[0];
  const who = from ? nameAndAddress(from) : '';
  return format(when, who);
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

/**
 * "Attached" in the languages people write mail in. Words in Latin, Greek
 * and Cyrillic script must stand alone; the others are matched anywhere.
 */
const ATTACH_WORDS = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${[
    'attach(?:ed|ing|ment|ments)?', 'enclos(?:ed|ure)', 'see the file', 'find the file', 'pfa',
    'pi[eè]ces? jointes?', 'ci-joint(?:e|es|s)?', 'en pi[eè]ce jointe',
    'anh[äa]ng(?:e|en)?', 'angeh[äa]ngt', 'anbei', 'beigef[üu]gt', 'im anhang',
    'adjunt(?:o|a|os|as|ado|ada)', 'anex(?:o|a|os|as|ado|ada)', 'allegat(?:o|i|a|e)', 'allego',
    'bijlagen?', 'bijgevoegd', 'bilag(?:a|an|or)', 'bifoga(?:d|t|de|r)', 'vedh[æa]ftet', 'vedlagt', 'vedlegg', 'liit(?:e|te)\\p{L}*',
    'za[łl][ąa]cz\\p{L}*', 'p[řr][íi]lo(?:h|z)\\p{L}*', 'ata[șş]at\\p{L}*', 'mell[ée]klet\\p{L}*', 'csatol\\p{L}*',
    'ekteki', 'ekli', 'eklenti\\p{L}*', 'lampiran', 'terlampir', 'đính kèm', 'συνημμέν\\p{L}*',
    'вложени\\p{L}*', 'прикрепл\\p{L}*', 'приложени\\p{L}*', 'вкладенн\\p{L}*',
  ].join('|')})(?![\\p{L}\\p{N}])|附件|附上|添付|첨부|مرفق|پیوست|منسلک|מצורף|संलग्न|अनुलग्न|সংযুক্ত|ਨੱਥੀ|જોડાણ|જોડેલ|இணைப்பு|இணைத்து|అటాచ్|జతచేస|ಲಗತ್ತ|അറ്റാച്ച്|ചേർത്തിട്ടുണ്ട്|แนบ`,
  'iu',
);

/** The text says something is attached (quoted history doesn't count). */
export function mentionsAttachment(text: string): boolean {
  const own = text
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('>'))
    .join('\n')
    .split(/\nOn .{4,120} wrote:\n/)[0];
  return ATTACH_WORDS.test(own ?? '');
}

const LEFTOVER = /\{\{[^{}\n]{1,40}\}\}|\[[A-Z][A-Z0-9 _-]{1,30}\]|(?<![\p{L}\p{N}])(?:TODO|TBD|FIXME|XXX)(?![\p{L}\p{N}])/gu;

/** Bits a template or a note left behind: {{name}}, [COMPANY], to-do markers (at most three, each once). */
export function leftovers(text: string): string[] {
  return [...new Set(text.match(LEFTOVER) ?? [])].slice(0, 3);
}

/** Recipients outside the sender's own domain(s). */
export function externalRecipients(recipients: readonly Recipient[], ownDomains: ReadonlySet<string>): Recipient[] {
  return recipients.filter((recipient) => !ownDomains.has(recipient.email.split('@')[1]?.toLowerCase() ?? ''));
}

export interface FromChoice {
  readonly identity: Identity;
  /** Send as identity+tag@ (the message was sent to that tagged address). */
  readonly tag: string | null;
}

/**
 * Who a reply goes out from: the identity the message was sent to (To, Cc,
 * Bcc, then Delivered-To), also when it was sent to a +tag of it, else one on
 * the domain it was sent to (*@domain).
 */
export function addressedIdentity(identities: readonly Identity[], original: Email, deliveredTo: readonly string[] = []): FromChoice | null {
  const addressed = [...[...(original.to ?? []), ...(original.cc ?? []), ...(original.bcc ?? [])].map(lower), ...deliveredTo.map((email) => email.toLowerCase())];
  const email = (identity: Identity) => (identity.email ?? '').toLowerCase();
  for (const address of addressed) {
    const exact = identities.find((identity) => email(identity) === address);
    if (exact) return { identity: exact, tag: null };
    const tagged = identities.find((identity) => email(identity) === baseAddress(address));
    if (tagged) return { identity: tagged, tag: plusTag(address) };
  }
  const domains = new Set(addressed.map((address) => address.split('@')[1]));
  const wildcard = identities.find((identity) => identity.email?.startsWith('*@') && domains.has(identity.email.slice(2).toLowerCase()));
  return wildcard ? { identity: wildcard, tag: null } : null;
}

/** The identity to send from: the one asked for, the one the message was sent to, else the account's first that isn't for replies only. */
export function pickIdentity(identities: readonly Identity[], original: Email | null, preferred?: string | null, replyOnly: ReadonlySet<string> = new Set()): Identity | null {
  if (preferred) {
    const chosen = identities.find((identity) => identity.id === preferred);
    if (chosen) return chosen;
  }
  const addressed = original ? addressedIdentity(identities, original) : null;
  if (addressed) return addressed.identity;
  return identities.find((identity) => !replyOnly.has(identity.id)) ?? identities[0] ?? null;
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
  /** Our own Message-ID (without < >), so a draft saved offline can be found again; else the server makes one. */
  readonly messageId?: string;
  /**
   * People @mentioned who are still in To or Cc (never Bcc), as the
   * X-Aird-Mentions header: Aird marks the mail for them ("Ravi mentioned you").
   * Only the message as sent carries it; drafts don't.
   */
  readonly mentions?: readonly string[];
}

/** The header Aird's mail server side reads for @mentions (aird/next/mail/autotags.py). */
export const MENTIONS_HEADER = 'header:X-Aird-Mentions:asAddresses';

/** The mentioned addresses still in To or Cc, each once (Bcc never: the others would see it). */
export function mentionedInTo(mentions: readonly string[], to: readonly Recipient[], cc: readonly Recipient[]): string[] {
  const visible = new Set([...to, ...cc].map((recipient) => recipient.email.trim().toLowerCase()));
  const out = new Map<string, string>();
  for (const address of mentions) {
    const key = address.trim().toLowerCase();
    if (key && visible.has(key) && !out.has(key)) out.set(key, address.trim());
  }
  return [...out.values()];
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
  if (draft.messageId) object.messageId = [draft.messageId];
  if (draft.sender) object.sender = [draft.sender];
  if (draft.replyTo.length) object.replyTo = draft.replyTo;
  if (draft.inReplyTo.length) object.inReplyTo = draft.inReplyTo;
  if (draft.references.length) object.references = draft.references;
  if (draft.receipt) object['header:Disposition-Notification-To:asAddresses'] = [draft.from];
  const mentioned = mentionedInTo(draft.mentions ?? [], draft.to, draft.cc);
  if (mentioned.length) object[MENTIONS_HEADER] = mentioned.map((email) => ({ name: null, email }));
  if (draft.priority !== 'normal') {
    object['header:Importance:asText'] = draft.priority === 'high' ? 'High' : 'Low';
    object['header:X-Priority:asText'] = draft.priority === 'high' ? '1' : '5';
  }
  return object;
}

/** Everyone the message goes to, for the SMTP envelope. */
export function envelopeRecipients(draft: Draft): string[] {
  return uniqueAddresses([...draft.to, ...draft.cc, ...draft.bcc]);
}

/** Each address once (as first written), whatever its case: one copy per person. */
export function uniqueAddresses(list: readonly Recipient[]): string[] {
  const seen = new Map<string, string>();
  for (const recipient of list) {
    const email = recipient.email.trim();
    if (email && !seen.has(email.toLowerCase())) seen.set(email.toLowerCase(), email);
  }
  return [...seen.values()];
}
