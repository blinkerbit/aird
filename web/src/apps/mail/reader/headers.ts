// What a message's headers say, for the reader's badges and banners: mailing
// list and unsubscribe, authentication results, spam scores, importance,
// read-receipt requests and where it was delivered.
import type { Email, EmailAddress } from '../data/types';

function header<T>(email: Email, name: string): T | undefined {
  return (email as unknown as Record<string, unknown>)[name] as T | undefined;
}

export interface AuthVerdict {
  readonly spf: string | null;
  readonly dkim: string | null;
  readonly dmarc: string | null;
}

function verdict(text: string, method: string): string | null {
  const match = new RegExp(`\\b${method}=(\\w+)`, 'i').exec(text);
  return match?.[1]?.toLowerCase() ?? null;
}

export function authResults(email: Email): AuthVerdict {
  const text = header<string>(email, 'header:Authentication-Results:asText') ?? '';
  const spfHeader = header<string>(email, 'header:Received-SPF:asText') ?? '';
  return {
    spf: verdict(text, 'spf') ?? (/^\s*(\w+)/.exec(spfHeader)?.[1]?.toLowerCase() ?? null),
    dkim: verdict(text, 'dkim'),
    dmarc: verdict(text, 'dmarc'),
  };
}

const FAILING = new Set(['fail', 'softfail', 'permerror']);

/** The sender's domain failed DMARC, or SPF and DKIM both failed. */
export function looksForged(email: Email): boolean {
  const auth = authResults(email);
  if (auth.dmarc && FAILING.has(auth.dmarc)) return true;
  return !!auth.spf && FAILING.has(auth.spf) && !!auth.dkim && FAILING.has(auth.dkim);
}

/** Where a spam header's score is: after "score=" when it says so (X-Spam-Status lists other numbers too), else the first number. */
const scoreText = (raw: string) => (raw.includes('score=') ? (raw.split('score=')[1] ?? '') : raw);

export function spamScore(email: Email): number | null {
  // The first of these headers that says something (an empty one doesn't count).
  const raw = ['header:X-Spam-Score:asText', 'header:X-Spam-Status:asText', 'header:X-Spam-Result:asText'].map((name) => header<string>(email, name)?.trim()).find(Boolean);
  if (!raw) return null;
  const match = /(-?\d+(?:\.\d+)?)/.exec(scoreText(raw));
  return match ? Number(match[1]) : null;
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
