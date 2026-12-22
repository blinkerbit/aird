// PGP/MIME (RFC 3156) for mail Aird encrypts in the browser, and reading what
// comes out of a decrypted message.
//
// Encrypting a message keeps its envelope headers (From, To, Cc, Subject,
// Date, Message-ID, threading) outside, readable, as Stalwart's encryption at
// rest does; the content headers (Content-*) and the body go inside:
//
//   <headers>                                  multipart/encrypted; protocol="application/pgp-encrypted"
//   --b  Content-Type: application/pgp-encrypted      "Version: 1"
//   --b  Content-Type: application/octet-stream       -----BEGIN PGP MESSAGE----- …
//
// The decrypted part is a MIME entity; postal-mime (loaded on demand) reads it.
import type * as PostalMimeModule from 'postal-mime';
import type { Attachment, Email as ParsedEmail } from 'postal-mime';

const CRLF = '\r\n';
const enc = new TextEncoder();

export interface SplitMessage {
  /** Each header as written, folded lines joined with their line breaks. */
  readonly headers: readonly string[];
  readonly body: Uint8Array;
}

function headerEnd(raw: Uint8Array): { at: number; skip: number } {
  for (let i = 0; i + 1 < raw.length; i += 1) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) return { at: i, skip: 2 };
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) return { at: i, skip: 4 };
  }
  return { at: raw.length, skip: 0 };
}

/** Headers and body of a raw message. */
export function splitMessage(raw: Uint8Array): SplitMessage {
  const end = headerEnd(raw);
  const text = new TextDecoder().decode(raw.subarray(0, end.at));
  const headers: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length) headers[headers.length - 1] += CRLF + line;
    else if (line) headers.push(line);
  }
  return { headers, body: raw.subarray(Math.min(raw.length, end.at + end.skip)) };
}

const nameOf = (header: string) => header.slice(0, Math.max(0, header.indexOf(':'))).trim().toLowerCase();

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The part that gets encrypted: the content headers and the body. */
export function innerEntity(split: SplitMessage): Uint8Array {
  const content = split.headers.filter((header) => nameOf(header).startsWith('content-'));
  if (!content.some((header) => nameOf(header) === 'content-type')) content.unshift('Content-Type: text/plain; charset=us-ascii');
  return concat(enc.encode(content.join(CRLF) + CRLF + CRLF), split.body);
}

function boundary(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `aird-pgp-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** The whole PGP/MIME message: the envelope headers outside, `armored` (the encrypted entity) inside. */
export function pgpMimeMessage(split: SplitMessage, armored: string): Uint8Array {
  const mark = boundary();
  const outside = split.headers.filter((header) => {
    const name = nameOf(header);
    return name !== 'mime-version' && !name.startsWith('content-');
  });
  const text = [
    ...outside,
    'MIME-Version: 1.0',
    `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="${mark}"`,
    '',
    'This is an OpenPGP/MIME encrypted message (RFC 3156).',
    `--${mark}`,
    'Content-Type: application/pgp-encrypted',
    'Content-Description: PGP/MIME version identification',
    '',
    'Version: 1',
    '',
    `--${mark}`,
    'Content-Type: application/octet-stream; name="encrypted.asc"',
    'Content-Description: OpenPGP encrypted message',
    'Content-Disposition: inline; filename="encrypted.asc"',
    '',
    armored.replace(/\r?\n/g, CRLF).trimEnd(),
    '',
    `--${mark}--`,
    '',
  ].join(CRLF);
  return enc.encode(text);
}

/** Encrypt a raw message with `encrypt` (bytes → armored); the PGP/MIME message. */
export async function encryptMessage(raw: Uint8Array, encrypt: (inner: Uint8Array) => Promise<string>): Promise<Uint8Array> {
  const split = splitMessage(raw);
  return pgpMimeMessage(split, await encrypt(innerEntity(split)));
}

// --------------------------------------------------------------------------- reading

export interface OpenedFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly bytes: Uint8Array;
  readonly cid: string | null;
  readonly inline: boolean;
}

export interface OpenedMessage {
  readonly html: string | null;
  readonly text: string | null;
  readonly files: readonly OpenedFile[];
}

let parser: Promise<typeof PostalMimeModule> | null = null;

function loadParser(): Promise<typeof PostalMimeModule> {
  parser ??= import('postal-mime').catch((error: unknown) => {
    parser = null;
    throw error;
  });
  return parser;
}

function bytesOf(content: Attachment['content']): Uint8Array {
  if (typeof content === 'string') return enc.encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** Read a decrypted MIME entity: its HTML, its text and its files. */
export async function readEntity(bytes: Uint8Array): Promise<OpenedMessage> {
  const { default: PostalMime } = await loadParser();
  const parsed: ParsedEmail = await PostalMime.parse(bytes, { attachmentEncoding: 'arraybuffer' });
  const files = parsed.attachments.map((part): OpenedFile => {
    const data = bytesOf(part.content);
    return {
      name: part.filename ?? '',
      type: (part.mimeType || 'application/octet-stream').toLowerCase(),
      size: data.length,
      bytes: data,
      cid: part.contentId ? part.contentId.replace(/^<|>$/g, '') : null,
      inline: part.disposition === 'inline' || !!part.related,
    };
  });
  return { html: parsed.html ?? null, text: parsed.text ?? null, files };
}
