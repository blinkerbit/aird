// Mail files: splitting .mbox files and reading .zip archives of .eml files
// for import, and writing .mbox or .zip for export. Pure functions on bytes,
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

/** Messages as one mboxrd file. */
export function writeMbox(messages: readonly ExportMessage[]): Blob {
  const parts: BlobPart[] = [];
  for (const message of messages) {
    const sender = message.from.replace(/\s+/g, '') || 'MAILER-DAEMON';
    const body = latin1.decode(message.bytes).replace(/\r\n/g, '\n').replace(/^(>*From )/gm, '>$1');
    parts.push(bytesOf(`From ${sender} ${mboxDate(message.date)}\n${body}${body.endsWith('\n') ? '' : '\n'}\n`));
  }
  return new Blob(parts, { type: 'application/mbox' });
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

/** The central directory entry at `at`, or null where there is none. */
function centralEntry(bytes: Uint8Array, view: DataView, at: number, utf8: TextDecoder): ZipEntry | null {
  if (view.getUint32(at, true) !== 0x02014b50) return null;
  const method = view.getUint16(at + 10, true);
  const size = view.getUint32(at + 20, true);
  const nameLength = view.getUint16(at + 28, true);
  const extraLength = view.getUint16(at + 30, true);
  const commentLength = view.getUint16(at + 32, true);
  const local = view.getUint32(at + 42, true);
  const path = utf8.decode(bytes.subarray(at + 46, at + 46 + nameLength));
  return { path, method, size, local, next: at + 46 + nameLength + extraLength + commentLength };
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

/** .eml files in a .zip, with the folder each was in. */
export async function readZip(bytes: Uint8Array, name: string): Promise<MailFileMessage[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndRecord(bytes, view);
  if (end < 0) throw new Error('not a zip');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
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

/** A .zip of .eml files (stored, not compressed: mail compresses poorly once encoded). */
export function writeZip(messages: readonly ExportMessage[]): Blob {
  const encoder = new TextEncoder();
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const used = new Set<string>();
  for (const message of messages) {
    const path = unusedPath(message.name, used);
    used.add(path);
    const name = encoder.encode(path);
    const crc = crc32(message.bytes);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint32(14, crc, true);
    lv.setUint32(18, message.bytes.length, true);
    lv.setUint32(22, message.bytes.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const entry = new Uint8Array(46 + name.length);
    const cv = new DataView(entry.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, message.bytes.length, true);
    cv.setUint32(24, message.bytes.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    entry.set(name, 46);
    parts.push(local, message.bytes as BlobPart);
    central.push(entry);
    offset += local.length + message.bytes.length;
  }
  const size = central.reduce((total, entry) => total + entry.length, 0);
  const tail = new Uint8Array(22);
  const tv = new DataView(tail.buffer);
  tv.setUint32(0, 0x06054b50, true);
  tv.setUint16(8, central.length, true);
  tv.setUint16(10, central.length, true);
  tv.setUint32(12, size, true);
  tv.setUint32(16, offset, true);
  return new Blob([...parts, ...(central as BlobPart[]), tail], { type: 'application/zip' });
}

/** Read whatever file was picked: .zip, .mbox, or a single .eml. */
export async function readMailFile(name: string, bytes: Uint8Array): Promise<MailFileMessage[]> {
  if (/\.zip$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return readZip(bytes, name);
  if (/\.mbox$|\.mbx$/i.test(name) || latin1.decode(bytes.subarray(0, 5)) === 'From ') return splitMbox(bytes, name);
  return [{ name, bytes, keywords: keywordsOf(bytes) }];
}
