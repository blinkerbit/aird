// Mail files: splitting .mbox files and reading .zip archives of .eml files
// for import, and writing .mbox or .zip for export, one message at a time so
// an export never has to hold the whole mailbox. Pure functions on bytes,
// used by the mail-io worker (and on the page when there is no worker).
// Messages stay bytes throughout: mail is 8-bit, not always UTF-8.

export interface MailFileMessage {
  /** Where it came from: "inbox.mbox #12", "export/Work/1.eml". */
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Keywords read from Status / X-Status / X-Mozilla-Status headers. */
  readonly keywords: readonly string[];
  /** The folder it was in (a .zip path), when known. */
  readonly folder?: string;
}

export interface ExportMessage {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Envelope sender for the mbox "From " line. */
  readonly from: string;
  readonly date: number;
}

const latin1 = new TextDecoder('latin1');

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) out[index] = text.charCodeAt(index) & 0xff;
  return out;
}

/** The header block of a message, as text. */
function headerText(bytes: Uint8Array): string {
  const sample = latin1.decode(bytes.subarray(0, Math.min(bytes.length, 64 * 1024)));
  const end = sample.search(/\r?\n\r?\n/);
  return end < 0 ? sample : sample.slice(0, end);
}

function header(headers: string, name: string): string | null {
  const match = new RegExp(`^${name}:[ \\t]*(.*(?:\\r?\\n[ \\t].*)*)`, 'im').exec(headers);
  return match?.[1]?.replace(/\r?\n[ \t]+/g, ' ').trim() ?? null;
}

/** The letters of mbox Status and X-Status headers. */
const STATUS_LETTERS: readonly (readonly [letter: string, keyword: string])[] = [
  ['R', '$seen'],
  ['F', '$flagged'],
  ['A', '$answered'],
  ['T', '$draft'],
];

/** The bits of Thunderbird's X-Mozilla-Status header (four hex digits). */
const MOZILLA_BITS: readonly (readonly [bit: number, keyword: string])[] = [
  [0x0001, '$seen'],
  [0x0002, '$answered'],
  [0x0004, '$flagged'],
  [0x1000, '$forwarded'],
];

function statusKeywords(headers: string): string[] {
  const status = `${header(headers, 'Status') ?? ''}${header(headers, 'X-Status') ?? ''}`;
  return STATUS_LETTERS.filter(([letter]) => status.includes(letter)).map(([, keyword]) => keyword);
}

function mozillaKeywords(headers: string): string[] {
  const mozilla = header(headers, 'X-Mozilla-Status');
  if (!mozilla || !/^[0-9a-f]{4}$/i.test(mozilla)) return [];
  const bits = Number.parseInt(mozilla, 16);
  return MOZILLA_BITS.filter(([bit]) => (bits & bit) !== 0).map(([, keyword]) => keyword);
}

/** Gmail's Takeout labels: read unless labelled Unread, starred when Starred. */
function gmailKeywords(headers: string): string[] {
  const labels = header(headers, 'X-Gmail-Labels');
  if (!labels) return [];
  const list = labels.split(',').map((label) => label.trim().toLowerCase());
  const out: string[] = [];
  if (!list.includes('unread')) out.push('$seen');
  if (list.includes('starred')) out.push('$flagged');
  return out;
}

/** Read/starred/answered/draft flags as JMAP keywords. */
export function keywordsOf(bytes: Uint8Array): string[] {
  const headers = headerText(bytes);
  return [...new Set([...statusKeywords(headers), ...mozillaKeywords(headers), ...gmailKeywords(headers)])];
}

/** Split an mbox file (mboxo or mboxrd) into messages. */
export function splitMbox(bytes: Uint8Array, name: string): MailFileMessage[] {
  const text = latin1.decode(bytes);
  const out: MailFileMessage[] = [];
  const starts: number[] = [];
  const pattern = /(^|\n)From [^\n]*\n/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) starts.push(match.index + (match[1] ? 1 : 0));
  if (!starts.length) {
    // Not mbox after all: one message.
    return [{ name, bytes, keywords: keywordsOf(bytes) }];
  }
  starts.forEach((start, index) => {
    const lineEnd = text.indexOf('\n', start) + 1;
    const end = starts[index + 1] ?? text.length;
    // mboxrd: ">From " → "From ", ">>From " → ">From ".
    const body = text.slice(lineEnd, end).replace(/\n$/, '').replace(/^>(>*From )/gm, '$1');
    const message = bytesOf(body);
    if (message.length) out.push({ name: `${name} #${index + 1}`, bytes: message, keywords: keywordsOf(message) });
  });
  return out;
}

function mboxDate(ms: number): string {
  // asctime: "Mon Jan  2 15:04:05 2006", in UTC.
  const date = new Date(ms);
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, ' ')} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}

/**
 * Writes an export file a message at a time: each call returns the bytes to
 * add to the end of the file, so nothing but a .zip's directory stays behind.
 */
export interface MailWriter {
  add(message: ExportMessage): Uint8Array[];
  /** The bytes that close the file. */
  finish(): Uint8Array[];
}

export type ExportFormat = 'mbox' | 'zip';

export const MIME_TYPES: Readonly<Record<ExportFormat, string>> = { mbox: 'application/mbox', zip: 'application/zip' };

/** One message as an mboxrd entry: a From line, the message with "From " lines quoted, a blank line. */
function mboxEntry(message: ExportMessage): Uint8Array {
  const sender = message.from.replace(/\s+/g, '') || 'MAILER-DAEMON';
  const body = latin1.decode(message.bytes).replace(/\r\n/g, '\n').replace(/^(>*From )/gm, '>$1');
  return bytesOf(`From ${sender} ${mboxDate(message.date)}\n${body}${body.endsWith('\n') ? '' : '\n'}\n`);
}

/** An mboxrd file. */
export function mboxWriter(): MailWriter {
  return { add: (message) => [mboxEntry(message)], finish: () => [] };
}

function writeAll(writer: MailWriter, messages: readonly ExportMessage[], type: string): Blob {
  const parts: BlobPart[] = [];
  for (const message of messages) parts.push(...(writer.add(message) as BlobPart[]));
  parts.push(...(writer.finish() as BlobPart[]));
  return new Blob(parts, { type });
}

/** Messages as one mboxrd file. */
export function writeMbox(messages: readonly ExportMessage[]): Blob {
  return writeAll(mboxWriter(), messages, MIME_TYPES.mbox);
}

/** A writer for the format. */
export function writerFor(format: ExportFormat): MailWriter {
  return format === 'zip' ? zipWriter() : mboxWriter();
}

/** A spreadsheet would run a cell starting like this as a formula: such text gets a ' in front. */
const FORMULA = /^[=+\-@\t\r]/;

/** One CSV line (RFC 4180: quoted when needed, CRLF at the end); text that looks like a formula is made safe. */
export function csvLine(cells: readonly (string | number | boolean)[]): string {
  const quoted = cells.map((cell) => {
    const text = typeof cell === 'string' && FORMULA.test(cell) ? `'${cell}` : String(cell);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  });
  return `${quoted.join(',')}\r\n`;
}

// ZIP: enough of the format for .eml archives (stored or deflated entries).

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Where the end of central directory record starts (within the last 64 KB, after any comment), or -1. */
function findEndRecord(bytes: Uint8Array, view: DataView): number {
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) return at;
  }
  return -1;
}

const MAX16 = 0xffff;
const MAX32 = 0xffffffff;

/** A ZIP64 archive's entry count and directory start, from the locator just before the end record; null in a plain zip. */
function zip64End(bytes: Uint8Array, view: DataView, end: number): { count: number; at: number } | null {
  const locator = end - 20;
  if (locator < 0 || view.getUint32(locator, true) !== 0x07064b50) return null;
  const record = Number(view.getBigUint64(locator + 8, true));
  if (record + 56 > bytes.length || view.getUint32(record, true) !== 0x06064b50) return null;
  return { count: Number(view.getBigUint64(record + 32, true)), at: Number(view.getBigUint64(record + 48, true)) };
}

/** One file listed in the central directory. */
interface ZipEntry {
  readonly path: string;
  /** 0: stored, 8: deflated. */
  readonly method: number;
  /** Compressed size. */
  readonly size: number;
  /** Where its local header starts. */
  readonly local: number;
  /** Where the next central directory entry starts. */
  readonly next: number;
}

/**
 * ZIP64's extra field (tag 1) holds, in this order, each of the sizes and the
 * offset that didn't fit in 32 bits (those are written as 0xffffffff).
 */
function zip64Values(view: DataView, at: number, length: number, fields: { size: number; compressed: number; local: number }): { compressed: number; local: number } {
  let { compressed, local } = fields;
  for (let field = at; field + 4 <= at + length; ) {
    const tag = view.getUint16(field, true);
    const size = view.getUint16(field + 2, true);
    if (tag === 1) {
      let value = field + 4;
      const next = () => {
        const out = Number(view.getBigUint64(value, true));
        value += 8;
        return out;
      };
      if (fields.size === MAX32) next();
      if (fields.compressed === MAX32) compressed = next();
      if (fields.local === MAX32) local = next();
      break;
    }
    field += 4 + size;
  }
  return { compressed, local };
}

/** The central directory entry at `at`, or null where there is none. */
function centralEntry(bytes: Uint8Array, view: DataView, at: number, utf8: TextDecoder): ZipEntry | null {
  if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) return null;
  const method = view.getUint16(at + 10, true);
  const compressed = view.getUint32(at + 20, true);
  const size = view.getUint32(at + 24, true);
  const nameLength = view.getUint16(at + 28, true);
  const extraLength = view.getUint16(at + 30, true);
  const commentLength = view.getUint16(at + 32, true);
  const local = view.getUint32(at + 42, true);
  const path = utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength));
  const big = compressed === MAX32 || size === MAX32 || local === MAX32;
  const values = big ? zip64Values(view, at + 46 + nameLength, extraLength, { size, compressed, local }) : { compressed, local };
  return { path, method, size: values.compressed, local: values.local, next: at + 46 + nameLength + extraLength + commentLength };
}

/** An entry's bytes, stored or deflated; null for any other compression. */
async function entryBytes(bytes: Uint8Array, view: DataView, entry: ZipEntry): Promise<Uint8Array | null> {
  // The data follows the local header, whose name and extra field lengths are its own.
  const dataStart = entry.local + 30 + view.getUint16(entry.local + 26, true) + view.getUint16(entry.local + 28, true);
  const raw = bytes.subarray(dataStart, dataStart + entry.size);
  if (entry.method === 0) return raw.slice();
  if (entry.method === 8) return inflate(raw);
  return null;
}

/** .eml files, but not the copies of their metadata macOS adds to archives. */
const isMailPath = (path: string) => /\.eml$/i.test(path) && !path.startsWith('__MACOSX/');

function zipMessage(name: string, path: string, bytes: Uint8Array): MailFileMessage {
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined;
  return { name: `${name}: ${path}`, bytes, keywords: keywordsOf(bytes), ...(folder ? { folder } : {}) };
}

/** .eml files in a .zip (ZIP64 too), with the folder each was in. */
export async function readZip(bytes: Uint8Array, name: string): Promise<MailFileMessage[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndRecord(bytes, view);
  if (end < 0) throw new Error('not a zip');
  const big = zip64End(bytes, view, end);
  const count = big?.count ?? view.getUint16(end + 10, true);
  let at = big?.at ?? view.getUint32(end + 16, true);
  const out: MailFileMessage[] = [];
  const utf8 = new TextDecoder();
  for (let index = 0; index < count; index += 1) {
    const entry = centralEntry(bytes, view, at, utf8);
    if (!entry) break;
    at = entry.next;
    const message = isMailPath(entry.path) ? await entryBytes(bytes, view, entry) : null;
    if (message) out.push(zipMessage(name, entry.path, message));
  }
  return out;
}

/** A path not in the archive yet: the name with characters archives refuse replaced, else "name (2).eml", "name (3).eml" … */
function unusedPath(name: string, used: ReadonlySet<string>): string {
  const safe = name.replace(/[\\:*?"<>|]+/g, '_');
  let path = safe;
  let copy = 2;
  while (used.has(path)) {
    path = safe.replace(/(\.eml)?$/i, ` (${copy}).eml`);
    copy += 1;
  }
  return path;
}

/** Where plain zip fields run out: past these, the archive needs ZIP64 records. Tests lower them. */
export interface ZipLimits {
  readonly entries: number;
  readonly offset: number;
}

const ZIP_LIMITS: ZipLimits = { entries: MAX16, offset: MAX32 };

/** A local header: stored (no compression), UTF-8 name. A message is never 4 GB, so sizes always fit. */
function localHeader(name: Uint8Array, crc: number, size: number): Uint8Array {
  const local = new Uint8Array(30 + name.length);
  const view = new DataView(local.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0x0800, true); // UTF-8 names
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, name.length, true);
  local.set(name, 30);
  return local;
}

/** A central directory entry; an offset past the limit goes in a ZIP64 extra field. */
function centralHeader(name: Uint8Array, crc: number, size: number, offset: number, limits: ZipLimits): Uint8Array {
  const big = offset >= limits.offset;
  const entry = new Uint8Array(46 + name.length + (big ? 12 : 0));
  const view = new DataView(entry.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, big ? 45 : 20, true);
  view.setUint16(6, big ? 45 : 20, true);
  view.setUint16(8, 0x0800, true);
  view.setUint32(16, crc, true);
  view.setUint32(20, size, true);
  view.setUint32(24, size, true);
  view.setUint16(28, name.length, true);
  view.setUint16(30, big ? 12 : 0, true);
  view.setUint32(42, big ? MAX32 : offset, true);
  entry.set(name, 46);
  if (big) {
    const extra = 46 + name.length;
    view.setUint16(extra, 1, true);
    view.setUint16(extra + 2, 8, true);
    view.setBigUint64(extra + 4, BigInt(offset), true);
  }
  return entry;
}

/** The records that close the archive: ZIP64 ones first when a count or an offset is past the limits. */
function endRecords(count: number, size: number, start: number, limits: ZipLimits): Uint8Array[] {
  const big = count >= limits.entries || start >= limits.offset || size >= limits.offset;
  const tail = new Uint8Array(22);
  const view = new DataView(tail.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, big ? MAX16 : count, true);
  view.setUint16(10, big ? MAX16 : count, true);
  view.setUint32(12, big ? MAX32 : size, true);
  view.setUint32(16, big ? MAX32 : start, true);
  if (!big) return [tail];
  const record = new Uint8Array(56);
  const rv = new DataView(record.buffer);
  rv.setUint32(0, 0x06064b50, true);
  rv.setBigUint64(4, 44n, true);
  rv.setUint16(12, 45, true);
  rv.setUint16(14, 45, true);
  rv.setBigUint64(24, BigInt(count), true);
  rv.setBigUint64(32, BigInt(count), true);
  rv.setBigUint64(40, BigInt(size), true);
  rv.setBigUint64(48, BigInt(start), true);
  const locator = new Uint8Array(20);
  const lv = new DataView(locator.buffer);
  lv.setUint32(0, 0x07064b50, true);
  lv.setBigUint64(8, BigInt(start + size), true);
  lv.setUint32(16, 1, true);
  return [record, locator, tail];
}

/**
 * A .zip of .eml files (stored, not compressed: mail compresses poorly once
 * encoded). Only the directory is kept until the end; ZIP64 takes over past
 * 65,535 messages or 4 GB.
 */
export function zipWriter(limits: ZipLimits = ZIP_LIMITS): MailWriter {
  const encoder = new TextEncoder();
  const central: Uint8Array[] = [];
  const used = new Set<string>();
  let offset = 0;
  return {
    add(message) {
      const path = unusedPath(message.name, used);
      used.add(path);
      const name = encoder.encode(path);
      const crc = crc32(message.bytes);
      const local = localHeader(name, crc, message.bytes.length);
      central.push(centralHeader(name, crc, message.bytes.length, offset, limits));
      offset += local.length + message.bytes.length;
      return [local, message.bytes];
    },
    finish() {
      const size = central.reduce((total, entry) => total + entry.length, 0);
      return [...central, ...endRecords(central.length, size, offset, limits)];
    },
  };
}

/** A .zip of .eml files. */
export function writeZip(messages: readonly ExportMessage[], limits: ZipLimits = ZIP_LIMITS): Blob {
  return writeAll(zipWriter(limits), messages, MIME_TYPES.zip);
}

/** Read whatever file was picked: .zip, .mbox, or a single .eml. */
export async function readMailFile(name: string, bytes: Uint8Array): Promise<MailFileMessage[]> {
  if (/\.zip$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return readZip(bytes, name);
  if (/\.mbox$|\.mbx$/i.test(name) || latin1.decode(bytes.subarray(0, 5)) === 'From ') return splitMbox(bytes, name);
  return [{ name, bytes, keywords: keywordsOf(bytes) }];
}
