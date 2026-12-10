// What a message's headers say, for the reader's badges, banners and details:
// mailing list and unsubscribe, authentication results, spam scores,
// importance, read-receipt requests, where it was delivered and the servers
// it passed through.
//
// Headers a sender could forge (Authentication-Results, Received-SPF, the
// spam headers) are read from the top: Aird's mail server adds its own above
// whatever arrived with the message, so the first instance is the one to trust.
import type { Email, EmailAddress } from '../data/types';

function header<T>(email: Email, name: string): T | undefined {
  return (email as unknown as Record<string, unknown>)[name] as T | undefined;
}

/** The topmost instance of a header fetched both ways (…:all and the single form), trimmed; null when absent or empty. */
function topmost(email: Email, name: string): string | null {
  const all = header<readonly (string | null)[]>(email, `header:${name}:asText:all`);
  const value = all ? all.find((item) => item?.trim()) : header<string>(email, `header:${name}:asText`);
  return value?.trim() || null;
}

export interface AuthVerdict {
  readonly spf: string | null;
  readonly dkim: string | null;
  readonly dmarc: string | null;
}

/** One method's result in an Authentication-Results header (RFC 8601). */
export interface AuthResult {
  readonly result: string;
  /** ptype.property → value: smtp.mailfrom, header.d, header.from, policy.iprev… */
  readonly props: Readonly<Record<string, string>>;
}

/** Every result by method, in order (a message can carry two DKIM signatures). */
export function parseAuthResults(text: string): ReadonlyMap<string, readonly AuthResult[]> {
  const out = new Map<string, AuthResult[]>();
  // Comments in parentheses say nothing the results don't.
  const plain = text.replace(/\([^()]*\)/g, ' ');
  // The first part is the server that checked (the authserv-id).
  for (const part of plain.split(';').slice(1)) {
    // "method[/version]=result prop.name=value …", with spaces allowed around "=".
    const [head = '', ...rest] = part
      .split('=')
      .map((piece) => piece.trim())
      .join('=')
      .split(/\s+/);
    const at = head.indexOf('=');
    const method = head.slice(0, at).replace(/\/\d+$/, '').toLowerCase();
    const result = head.slice(at + 1).toLowerCase();
    if (at <= 0 || !METHOD_NAME.test(method) || !RESULT_NAME.test(result)) continue;
    out.set(method, [...(out.get(method) ?? []), { result, props: propsOf(rest) }]);
  }
  return out;
}

const METHOD_NAME = /^[a-z][\w.-]*$/;
const RESULT_NAME = /^[a-z][\w-]*$/;
/** ptype.property, such as header.d or smtp.mailfrom. */
const PROP_NAME = /^[a-z][\w-]*\.[a-z][\w-]*$/;

/** The ptype.property=value pairs after a result. */
function propsOf(tokens: readonly string[]): Record<string, string> {
  const props: Record<string, string> = {};
  for (const token of tokens) {
    const at = token.indexOf('=');
    const name = token.slice(0, at).toLowerCase();
    if (at > 0 && PROP_NAME.test(name)) props[name] = token.slice(at + 1).replace(/^"|"$/g, '');
  }
  return props;
}

/** A method's passing result if any, else its first. */
const best = (list: readonly AuthResult[] | undefined): AuthResult | undefined => list?.find((item) => item.result === 'pass') ?? list?.[0];

function authOf(email: Email): ReadonlyMap<string, readonly AuthResult[]> {
  return parseAuthResults(topmost(email, 'Authentication-Results') ?? '');
}

export function authResults(email: Email): AuthVerdict {
  const results = authOf(email);
  const spfHeader = topmost(email, 'Received-SPF') ?? '';
  return {
    spf: best(results.get('spf'))?.result ?? (/^\s*(\w+)/.exec(spfHeader)?.[1]?.toLowerCase() ?? null),
    dkim: best(results.get('dkim'))?.result ?? null,
    dmarc: best(results.get('dmarc'))?.result ?? null,
  };
}

const FAILING = new Set(['fail', 'softfail', 'permerror']);

/** The sender's domain failed DMARC, or SPF and DKIM both failed. */
export function looksForged(email: Email): boolean {
  const auth = authResults(email);
  if (auth.dmarc && FAILING.has(auth.dmarc)) return true;
  return !!auth.spf && FAILING.has(auth.spf) && !!auth.dkim && FAILING.has(auth.dkim);
}

const domainOf = (address: string | null | undefined): string => (address ?? '').split('@').pop()?.toLowerCase() ?? '';

/** Whether a domain is the From domain or a parent/child of it (relaxed alignment). */
function aligned(domain: string, fromDomain: string): boolean {
  const a = domain.toLowerCase().replace(/^@/, '');
  if (!a || !fromDomain) return false;
  return a === fromDomain || a.endsWith(`.${fromDomain}`) || fromDomain.endsWith(`.${a}`);
}

/**
 * The server vouched for the sender: DMARC passed, or a DKIM signature of the
 * From domain did. Travel cards and the "verified" badge need this.
 */
export function verifiedSender(email: Email): boolean {
  const results = authOf(email);
  if (best(results.get('dmarc'))?.result === 'pass') return true;
  const from = domainOf(email.from?.[0]?.email);
  return (results.get('dkim') ?? []).some((dkim) => dkim.result === 'pass' && aligned(dkim.props['header.d'] ?? domainOf(dkim.props['header.i']), from));
}

export interface AuthLine {
  readonly method: 'spf' | 'dkim' | 'dmarc';
  readonly result: string;
  /** The domain the result is about (the envelope sender's, the signer's, the From address's). */
  readonly domain: string;
}

/** SPF, DKIM and DMARC as Aird's mail server saw them, for the details table. */
export function authLines(email: Email): AuthLine[] {
  const results = authOf(email);
  const verdict = authResults(email);
  const from = domainOf(email.from?.[0]?.email);
  const spf = best(results.get('spf'));
  const dkim = best(results.get('dkim'));
  const dmarc = best(results.get('dmarc'));
  const lines: AuthLine[] = [];
  if (verdict.spf) lines.push({ method: 'spf', result: verdict.spf, domain: domainOf(spf?.props['smtp.mailfrom'] ?? spf?.props['smtp.helo']) || from });
  if (verdict.dkim) lines.push({ method: 'dkim', result: verdict.dkim, domain: dkim?.props['header.d'] ?? (domainOf(dkim?.props['header.i']) || from) });
  if (verdict.dmarc) lines.push({ method: 'dmarc', result: verdict.dmarc, domain: dmarc?.props['header.from'] ?? from });
  return lines;
}

/** Where a spam header's score is: after "score=" when it says so (X-Spam-Status lists other numbers too), else the first number. */
const scoreText = (raw: string) => (raw.includes('score=') ? (raw.split('score=')[1] ?? '') : raw);

export function spamScore(email: Email): number | null {
  // The first of these headers that says something (an empty one doesn't count).
  const raw = ['X-Spam-Score', 'X-Spam-Status', 'X-Spam-Result'].map((name) => topmost(email, name)).find(Boolean);
  if (!raw) return null;
  const match = /(-?\d+(?:\.\d+)?)/.exec(scoreText(raw));
  return match ? Number(match[1]) : null;
}

/** "Yes"/"No" at the start of X-Spam-Status, when the server says so. */
export function spamVerdict(email: Email): boolean | null {
  const status = topmost(email, 'X-Spam-Status');
  if (!status) return null;
  if (/^\s*yes\b/i.test(status)) return true;
  return /^\s*no\b/i.test(status) ? false : null;
}

export interface ListInfo {
  readonly id: string | null;
  /** Can be undone with one click (RFC 8058). */
  readonly oneClick: boolean;
  readonly urls: readonly string[];
}

export function listInfo(email: Email): ListInfo | null {
  const id = header<string>(email, 'header:List-Id:asText')?.trim() || null;
  const urls = header<readonly string[]>(email, 'header:List-Unsubscribe:asURLs') ?? [];
  if (!id && !urls.length) return null;
  const post = header<string>(email, 'header:List-Unsubscribe-Post:asText') ?? '';
  return { id, urls, oneClick: /List-Unsubscribe=One-Click/i.test(post) && urls.some((url) => url.startsWith('https:')) };
}

/** The list's other links (List-Post, List-Archive) for the details table. */
export function listLinks(email: Email): { readonly post: readonly string[]; readonly archive: readonly string[] } {
  return {
    post: header<readonly string[]>(email, 'header:List-Post:asURLs') ?? [],
    archive: header<readonly string[]>(email, 'header:List-Archive:asURLs') ?? [],
  };
}

/** The text without its first <…> (from the first <, to the first > after it). */
function withoutAngled(text: string): string {
  const open = text.indexOf('<');
  const close = open < 0 ? -1 : text.indexOf('>', open + 1);
  return close < 0 ? text : text.slice(0, open) + text.slice(close + 1);
}

/** What the first <…> with something in it holds, or null. */
function firstAngled(text: string): string | null {
  for (let open = text.indexOf('<'); open >= 0; open = text.indexOf('<', open + 1)) {
    const close = text.indexOf('>', open + 1);
    if (close < 0) return null;
    if (close > open + 1) return text.slice(open + 1, close);
  }
  return null;
}

/** The list's name from List-Id ("Harbour weekly <weekly.harbour.example>"), else its id. */
export function listName(info: ListInfo): string | null {
  if (!info.id) return null;
  const name = withoutAngled(info.id).replace(/^"|"$/g, '').trim();
  return name || firstAngled(info.id);
}

export function importance(email: Email): 'high' | 'low' | null {
  const value = (header<string>(email, 'header:Importance:asText') ?? '').trim().toLowerCase();
  const priority = Number.parseInt(header<string>(email, 'header:X-Priority:asText') ?? '', 10);
  if (value === 'high' || priority === 1 || priority === 2) return 'high';
  if (value === 'low' || priority === 4 || priority === 5) return 'low';
  return null;
}

export function receiptTo(email: Email): EmailAddress | null {
  return header<readonly EmailAddress[]>(email, 'header:Disposition-Notification-To:asAddresses')?.[0] ?? null;
}

export function deliveredTo(email: Email): readonly string[] {
  const all = header<readonly (readonly EmailAddress[])[]>(email, 'header:Delivered-To:asAddresses:all') ?? [];
  return all.flat().map((address) => address.email);
}

/** Every Received header, topmost first, unfolded (the server only gives them raw). */
export function receivedHops(email: Email): readonly string[] {
  const raw = header<readonly string[]>(email, 'header:Received:all') ?? [];
  return raw.map((text) => text.replace(/\s+/g, ' ').trim());
}

export interface Hop {
  /** The name the sending server gave (HELO), if any. */
  readonly helo: string | null;
  /** Its name in reverse DNS, as the receiving server looked it up (null: none, or unknown). */
  readonly reverse: string | null;
  readonly ip: string | null;
  /** Who received it. */
  readonly by: string | null;
  /** When (ms), from the date after the last ";". */
  readonly at: number | null;
}

/** One Received header: "from helo (rdns [ip]) by host … ; date". */
export function parseReceived(text: string): Hop {
  const flat = text.replace(/\s+/g, ' ').trim();
  const semi = flat.lastIndexOf(';');
  const date = semi >= 0 ? Date.parse(flat.slice(semi + 1).trim()) : Number.NaN;
  const head = semi >= 0 ? flat.slice(0, semi) : flat;
  const { helo, comment } = fromClause(head);
  const bracketed = /\[(?:IPv6:)?([0-9a-f:.]+)\]/i;
  const ip = (bracketed.exec(comment) ?? bracketed.exec(head))?.[1] ?? null;
  const name = hostName(comment.trim().split(/[\s[]/)[0] ?? '');
  const by = /\bby\s+([^\s;(]+)/i.exec(head)?.[1] ?? null;
  return { helo, reverse: name && name.toLowerCase() !== 'unknown' ? name : null, ip, by, at: Number.isFinite(date) ? date : null };
}

/** "from helo (comment)": the name the sender gave, and what the receiving server noted about it. */
function fromClause(head: string): { helo: string | null; comment: string } {
  const at = head.search(/\bfrom\s/i);
  if (at < 0) return { helo: null, comment: '' };
  const rest = head.slice(at + 5).trimStart();
  const end = rest.search(/[\s(]/);
  const word = end < 0 ? rest : rest.slice(0, end);
  const after = rest.slice(word.length).trimStart();
  const close = after.indexOf(')');
  let comment = '';
  if (after.startsWith('(')) comment = close < 0 ? after.slice(1) : after.slice(1, close);
  return { helo: word.replace(/^\[|\]$/g, '') || null, comment };
}

/** A host name with a dot and a top-level domain of letters ("mail.example.com"); null for anything else. */
function hostName(text: string): string | null {
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(text) || !text.includes('.')) return null;
  return /^[a-z]{2,}$/i.test(text.split('.').pop() ?? '') ? text : null;
}

const PRIVATE_IP = /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80)/i;

/**
 * The hop where Aird's mail server took the message from the outside: the
 * topmost Received header from a public address. Null for mail that never
 * crossed the internet (sent on this server).
 */
export function arrivalHop(email: Email): Hop | null {
  for (const text of receivedHops(email)) {
    const hop = parseReceived(text);
    if (hop.ip && !PRIVATE_IP.test(hop.ip)) return hop;
  }
  return null;
}

/** When Aird's mail server received it: the date on the topmost Received header. */
export function receivedTime(email: Email): number | null {
  const first = receivedHops(email)[0];
  return first ? parseReceived(first).at : null;
}
