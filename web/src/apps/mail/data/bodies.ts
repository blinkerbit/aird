// Message bodies. The engine caches headers and the list's fields; the body
// (HTML or text, up to 1 MB) is fetched when a message opens, kept for the
// rest of the visit, and shared by the reader, reply quoting and printing.
import { getEngine } from '@engine';
import { encryptedBody } from '../e2ee/hooks';
import type { EmailBodyPart, EmailBodyValue } from './types';
import { BODY_ARGS } from './props';

export interface InlinePart {
  readonly blobId: string;
  readonly type: string;
  readonly size: number;
  readonly cid: string | null;
  readonly name: string | null;
}

export interface Body {
  /** The HTML to show (text parts become escaped paragraphs), never sanitized yet. */
  readonly html: string;
  /** Plain text of the message (for replies, read aloud, and the plain view). */
  readonly text: string;
  /** The message had HTML of its own. */
  readonly rich: boolean;
  /** The server cut a part short (over 1 MB). */
  readonly truncated: boolean;
  /** Images shown in the body (cid: references, or inline images in order). */
  readonly inline: readonly InlinePart[];
}

const KEEP = 60;
const cache = new Map<string, Promise<Body>>();

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Plain text as HTML: paragraphs kept, links left as text (the sanitizer links them). */
export function textToHtml(text: string): string {
  const lines = escapeHtml(text).split(/\r?\n/);
  const out: string[] = [];
  let quote = 0;
  for (const line of lines) {
    const depth = /^(?:&#62;\s?)+/.exec(line)?.[0].split('&#62;').length ?? 1;
    const level = depth - 1;
    while (quote < level) {
      out.push('<blockquote type="cite">');
      quote += 1;
    }
    while (quote > level) {
      out.push('</blockquote>');
      quote -= 1;
    }
    const content = level ? line.replace(/^(?:&#62;\s?)+/, '') : line;
    out.push(content ? `${content}<br>` : '<br>');
  }
  while (quote > 0) {
    out.push('</blockquote>');
    quote -= 1;
  }
  return `<div class="aird-plain">${out.join('\n')}</div>`;
}

/** Text of an HTML body, for replies and reading aloud. */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,head,title').forEach((node) => node.remove());
  doc.querySelectorAll('br').forEach((node) => node.replaceWith('\n'));
  doc.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,blockquote').forEach((node) => node.append('\n'));
  return (doc.body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

function partText(part: EmailBodyPart, values: Readonly<Record<string, EmailBodyValue>>): { value: string; truncated: boolean } | null {
  const value = part.partId ? values[part.partId] : undefined;
  return value ? { value: value.value, truncated: !!value.isTruncated } : null;
}

/** A Content-ID without its angle brackets. */
const bareCid = (cid: string) => cid.replace(/^<|>$/g, '');

/** What assembleBody gathers, part by part. */
interface Assembly {
  readonly html: string[];
  readonly text: string[];
  readonly inline: InlinePart[];
  rich: boolean;
  truncated: boolean;
}

/** One part of the HTML body: HTML as it is, other text as paragraphs, images where they stand. */
function addHtmlPart(body: Assembly, part: EmailBodyPart, values: Readonly<Record<string, EmailBodyValue>>): void {
  const type = (part.type ?? '').toLowerCase();
  if (type.startsWith('image/')) {
    if (part.blobId) addInlineImage(body, part, part.blobId, type);
    return;
  }
  const found = type.startsWith('text/') ? partText(part, values) : null;
  if (!found) return;
  body.truncated ||= found.truncated;
  if (type === 'text/html') {
    body.rich = true;
    body.html.push(found.value);
  } else {
    body.html.push(textToHtml(found.value));
  }
}

function addInlineImage(body: Assembly, part: EmailBodyPart, blobId: string, type: string): void {
  const cid = part.cid ? bareCid(part.cid) : null;
  body.inline.push({ blobId, type, size: part.size ?? 0, cid, name: part.name ?? null });
  // An image that is a part of its own shows where it stands in the message
  // (as reader/sanitize's inlineCid(), since it has no Content-ID).
  if (!cid) body.html.push(`<p><img src="cid:aird-inline-${body.inline.length - 1}" alt="${escapeHtml(part.name ?? '')}"></p>`);
}

/** One part of the plain-text body (an HTML one as its text). */
function addTextPart(body: Assembly, part: EmailBodyPart, values: Readonly<Record<string, EmailBodyValue>>): void {
  const type = (part.type ?? '').toLowerCase();
  const found = type.startsWith('text/') ? partText(part, values) : null;
  if (!found) return;
  body.truncated ||= found.truncated;
  body.text.push(type === 'text/html' ? htmlToText(found.value) : found.value);
}

/** Mark cid: images too, so the reader can fill them in (each Content-ID once). */
function addCidImages(inline: InlinePart[], parts: readonly EmailBodyPart[]): void {
  for (const part of parts) {
    const cid = bareCid(part.cid ?? '');
    if (!cid || !part.blobId || inline.some((item) => item.cid === cid)) continue;
    inline.push({ blobId: part.blobId, type: (part.type ?? '').toLowerCase(), size: part.size ?? 0, cid, name: part.name ?? null });
  }
}

export function assembleBody(
  htmlParts: readonly EmailBodyPart[],
  textParts: readonly EmailBodyPart[],
  values: Readonly<Record<string, EmailBodyValue>>,
): Body {
  const body: Assembly = { html: [], text: [], inline: [], rich: false, truncated: false };
  for (const part of htmlParts) addHtmlPart(body, part, values);
  for (const part of textParts) addTextPart(body, part, values);
  addCidImages(body.inline, [...htmlParts, ...textParts]);
  const html = body.html.join('\n');
  const plain = body.text.join('\n\n');
  return { html: html || textToHtml(plain), text: plain || htmlToText(html), rich: body.rich, truncated: body.truncated, inline: body.inline };
}

async function fetchBody(account: string, id: string): Promise<Body> {
  const [result] = await getEngine().jmap([
    ['Email/get', { accountId: account, ids: [id], properties: ['id', 'bodyValues', 'htmlBody', 'textBody', 'attachments'], bodyProperties: ['partId', 'blobId', 'size', 'name', 'type', 'charset', 'disposition', 'cid', 'location'], ...BODY_ARGS }],
  ]);
  const email = ((result?.list as readonly Record<string, unknown>[] | undefined) ?? [])[0];
  if (!email) throw new Error('gone');
  // Encrypted mail (e2ee flag on): opened on this device instead (e2ee/open).
  const sealed = await encryptedBody(account, id, (email.attachments ?? []) as readonly EmailBodyPart[]);
  if (sealed) return sealed;
  const values = (email.bodyValues ?? {}) as Readonly<Record<string, EmailBodyValue>>;
  const body = assembleBody((email.htmlBody ?? []) as readonly EmailBodyPart[], (email.textBody ?? []) as readonly EmailBodyPart[], values);
  // Attachments marked inline with a cid are images in the body too.
  const extra: InlinePart[] = [];
  for (const part of (email.attachments ?? []) as readonly EmailBodyPart[]) {
    const cid = part.cid ? bareCid(part.cid) : null;
    if (cid === null || !part.blobId || body.inline.some((item) => item.cid === cid)) continue;
    extra.push({ blobId: part.blobId, type: (part.type ?? '').toLowerCase(), size: part.size ?? 0, cid, name: part.name ?? null });
  }
  if (!extra.length) return body;
  return { ...body, inline: [...body.inline, ...extra] };
}

/** Put a body in the cache under an id of our own (a parsed .eml file, shown without importing it). */
export function primeBody(account: string, id: string, body: Body): void {
  cache.set(`${account}\n${id}`, Promise.resolve(body));
  while (cache.size > KEEP) cache.delete(cache.keys().next().value as string);
}

/** The body of a message (fetched once per visit). */
export function loadBody(account: string, id: string): Promise<Body> {
  const key = `${account}\n${id}`;
  let pending = cache.get(key);
  if (pending) {
    cache.delete(key);
    cache.set(key, pending);
    return pending;
  }
  pending = fetchBody(account, id);
  pending.catch(() => cache.delete(key));
  cache.set(key, pending);
  while (cache.size > KEEP) cache.delete(cache.keys().next().value as string);
  return pending;
}
