// The message body as it goes out: what was written (in the writing font,
// direction and language), the signature with its "-- " line, the quote and
// the company footer, in the order the settings ask for. Inline images go as
// cid: parts. Each added part carries a class, so a draft continued later can
// take them off again (splitDraft) instead of adding them twice.
import { getSetting } from '@shell';
import { escapeHtml, htmlToText } from '../data/bodies';
import type { Identity } from '../data/types';
import type { MailEditor } from './editor';
import { quoteText, type Part } from './model';

export type Signature = { readonly html: string; readonly text: string };

export interface InlineImage {
  readonly blobId: string;
  readonly cid: string;
  readonly type: string;
  readonly name: string;
  readonly size: number;
}

export const NO_TEXT: Signature = { html: '', text: '' };

/** Classes on the parts the composer adds around what was written. */
export const MARK = { body: 'aird-body', signature: 'aird-signature', footer: 'aird-footer', quote: 'aird-quote' } as const;

export function signatureOf(identity: Identity | null): Signature | null {
  if (!identity) return null;
  const html = (identity.htmlSignature ?? '').trim();
  const text = (identity.textSignature ?? '').trim();
  if (!html && !text) return null;
  return { html: html || escapeHtml(text).replace(/\n/g, '<br>'), text: text || htmlToText(html) };
}

/** The signature as it goes into the message, with the "-- " line when that's on. */
function signatureBlock(sig: Signature | null): Signature {
  if (!sig) return NO_TEXT;
  const delimiter = getSetting<boolean>('mail.signature_delimiter') === true;
  return { html: `<div class="${MARK.signature}">${delimiter ? '-- <br>' : ''}${sig.html}</div>`, text: `${delimiter ? '-- \n' : ''}${sig.text}` };
}

/** {{name}}, {{first_name}}, {{email}} and {{date}} in the footer, for the address it's sent from. */
export type FooterFields = Readonly<Record<'name' | 'first_name' | 'email' | 'date', string>>;

function fillFields(text: string, fields: FooterFields, html: boolean): string {
  return text.replace(/\{\{\s*(name|first_name|email|date)\s*\}\}/g, (_, key: keyof FooterFields) => (html ? escapeHtml(fields[key]) : fields[key]));
}

/** The footer set for everyone, if there is one, with its fields filled in. */
function companyFooter(fields: FooterFields): Signature {
  const footer = getSetting<Signature | null>('mail.company_signature');
  if (!footer?.text) return NO_TEXT;
  return { html: `<div class="${MARK.footer}">${fillFields(footer.html, fields, true)}</div>`, text: fillFields(footer.text, fields, false) };
}

/** Own text, signature, quote and footer, in the order the signature setting asks for. */
function inOrder<T>(own: T, sig: T, quote: T, footer: T): T[] {
  return getSetting<string>('mail.signature_placement') === 'bottom' ? [own, quote, sig, footer] : [own, sig, quote, footer];
}

const FONTS: Readonly<Record<string, string>> = { sans: 'Arial, Helvetica, sans-serif', serif: "Georgia, 'Times New Roman', serif", mono: "'Courier New', Courier, monospace" };
const SIZES: Readonly<Record<string, string>> = { small: '13px', normal: '14px', large: '17px' };

/** The writing font and size (settings), for the editor and for what is sent. */
export function composeStyle(): string {
  return `font-family:${FONTS[getSetting<string>('mail.compose_font')] ?? FONTS.sans};font-size:${SIZES[getSetting<string>('mail.compose_size')] ?? SIZES.normal}`;
}

/** The writing direction and language (settings), for the editors and what is sent. */
export function writing(): { readonly dir: 'auto' | 'ltr' | 'rtl'; readonly lang: string } {
  const dir = getSetting<string>('mail.compose_direction');
  return { dir: dir === 'ltr' || dir === 'rtl' ? dir : 'auto', lang: getSetting<string>('mail.compose_language') ?? '' };
}

export interface BodyInput {
  readonly plain: boolean;
  readonly text: string;
  readonly editor: MailEditor | null;
  /** What the rich editor starts from while it's still loading (it isn't there to ask yet). */
  readonly html?: string | null;
  readonly signature: Signature | null;
  readonly quote: Signature | null;
  /** Add the company footer (a continued draft may carry it already). */
  readonly footer: boolean;
  readonly fields: FooterFields;
  readonly images: ReadonlyMap<string, InlineImage>;
  /**
   * At send only: what was written, with its references made links (chips to
   * pill links, tokens in the text written out). The quote, signature and
   * footer are left as they are.
   */
  readonly refs?: { readonly html: (own: string) => string; readonly text: (own: string) => string } | null;
}

/** The message body: HTML (null in plain text), text, and the inline images the HTML uses. */
export function assembleBody(input: BodyInput): { html: string | null; text: string; inline: Part[]; own: string } {
  const sig = signatureBlock(input.signature);
  const footer = input.footer ? companyFooter(input.fields) : NO_TEXT;
  const quote = input.quote ?? NO_TEXT;
  const written = input.plain ? input.text : (input.editor?.getText() ?? input.text);
  const ownText = input.refs ? input.refs.text(written) : written;
  const text = inOrder(ownText, sig.text, quote.text, footer.text).filter(Boolean).join('\n\n').trim();
  if (input.plain) return { html: null, text, inline: [], own: ownText };
  const ownHtml = input.editor?.getHTML() ?? input.html ?? '';
  const own = input.refs ? input.refs.html(ownHtml) : ownHtml;
  const { dir, lang } = writing();
  const langAttribute = lang ? ` lang="${escapeHtml(lang)}"` : '';
  const styled = `<div class="${MARK.body}" dir="${dir}"${langAttribute} style="${composeStyle()}">${own}</div>`;
  const quoted = quote.html ? `<div class="${MARK.quote}">${quote.html}</div>` : '';
  let html = inOrder(styled, sig.html, quoted, footer.html).filter(Boolean).join('<br>');
  // Inline images: their object URLs become cid: references.
  for (const [url, part] of input.images) html = html.split(url).join(`cid:${part.cid}`);
  const inline = [...input.images.values()].filter((part) => html.includes(`cid:${part.cid}`)).map(({ blobId, type, name, size, cid }) => ({ blobId, type, name, size, cid }));
  return { html, text, inline, own: ownText };
}

/** Plain text as editor paragraphs, one per line. */
export function textToParagraphs(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join('');
}

/** The quote's text, its quoted lines marked with ">" as replies do. */
function quotedText(doc: Document, html: string): string {
  // A reply's quote is the "On … wrote:" line and a blockquote; a forward has none at the top.
  const cite = [...doc.body.children].find((child) => child.tagName === 'BLOCKQUOTE');
  if (!cite) return htmlToText(html);
  const quoted = htmlToText(cite.innerHTML);
  cite.remove();
  return quoteText(quoted, htmlToText(doc.body.innerHTML));
}

export interface DraftParts {
  /** What was written, without the parts the composer adds. */
  readonly own: string;
  readonly quote: Signature | null;
  readonly signature: boolean;
  readonly footer: boolean;
}

/** A saved draft's HTML, taken apart into what was written and what the composer added. */
export function splitDraft(html: string): DraftParts {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const take = (name: string): Element[] => {
    const found = [...doc.querySelectorAll(`.${name}`)];
    for (const node of found) node.remove();
    return found;
  };
  const signature = take(MARK.signature).length > 0;
  const footer = take(MARK.footer).length > 0;
  const quoteHtml = take(MARK.quote)
    .map((node) => node.innerHTML)
    .join('');
  const body = doc.querySelector(`.${MARK.body}`);
  const own = (body ? body.innerHTML : doc.body.innerHTML).trim();
  if (!quoteHtml) return { own, quote: null, signature, footer };
  const quoteDoc = new DOMParser().parseFromString(quoteHtml, 'text/html');
  return { own, quote: { html: quoteHtml, text: quotedText(quoteDoc, quoteHtml) }, signature, footer };
}
