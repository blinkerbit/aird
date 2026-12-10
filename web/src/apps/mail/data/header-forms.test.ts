// Every header property Mail asks the server for ('header:Name:asForm:all')
// uses a form RFC 8621 (section 4.1.2) allows for that header. Stalwart rejects
// the whole method call over one wrong form (the reader once lost every
// message's attachments that way). FakeJmap refuses those too now, but only
// for calls a test makes; this test reads the source, like i18n-keys.test.ts,
// so it also covers properties no test asks for.
import { describe, expect, it } from 'vitest';

// web/tsconfig.json leaves out Node's types, so these are loaded untyped.
interface NodeFs {
  readdirSync(path: string, options: { withFileTypes: true }): readonly { readonly name: string; isDirectory(): boolean }[];
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodePath {
  dirname(path: string): string;
  join(...parts: string[]): string;
  relative(from: string, to: string): string;
}
const load = (name: string): Promise<unknown> => import(/* @vite-ignore */ name);
const fs = (await load('node:fs')) as NodeFs;
const path = (await load('node:path')) as NodePath;
const url = (await load('node:url')) as { fileURLToPath(href: string): string };

const MAIL = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..');

type Form = 'raw' | 'text' | 'addresses' | 'groupedaddresses' | 'messageids' | 'date' | 'urls';

const RAW: readonly Form[] = ['raw'];
const TEXT: readonly Form[] = ['raw', 'text'];
const ADDRESSES: readonly Form[] = ['raw', 'addresses', 'groupedaddresses'];
const IDS: readonly Form[] = ['raw', 'messageids'];
const DATE: readonly Form[] = ['raw', 'date'];
const URLS: readonly Form[] = ['raw', 'urls'];

/** Headers RFC 5322 and RFC 2369 define, and the forms RFC 8621 allows for each; any other header takes every form. */
const DEFINED: Readonly<Record<string, readonly Form[]>> = {
  date: DATE,
  'resent-date': DATE,
  from: ADDRESSES,
  sender: ADDRESSES,
  'reply-to': ADDRESSES,
  to: ADDRESSES,
  cc: ADDRESSES,
  bcc: ADDRESSES,
  'resent-from': ADDRESSES,
  'resent-sender': ADDRESSES,
  'resent-to': ADDRESSES,
  'resent-cc': ADDRESSES,
  'resent-bcc': ADDRESSES,
  'message-id': IDS,
  'in-reply-to': IDS,
  references: IDS,
  'resent-message-id': IDS,
  subject: TEXT,
  comments: TEXT,
  keywords: TEXT,
  'return-path': RAW,
  received: RAW,
  'list-help': URLS,
  'list-unsubscribe': URLS,
  'list-subscribe': URLS,
  'list-post': URLS,
  'list-owner': URLS,
  'list-archive': URLS,
};

const PROPERTY = /^header:([A-Za-z0-9-]+)(?::as([A-Za-z]+))?(?::all)?$/;

/** Why the server would refuse this header property, or null when it's fine. */
function headerFormProblem(property: string): string | null {
  const match = PROPERTY.exec(property);
  if (!match) return 'not a header property';
  const name = (match[1] ?? '').toLowerCase();
  const form = (match[2] ?? 'raw').toLowerCase() as Form;
  if (!['raw', 'text', 'addresses', 'groupedaddresses', 'messageids', 'date', 'urls'].includes(form)) return `unknown form as${match[2] ?? ''}`;
  const allowed = DEFINED[name];
  if (allowed && !allowed.includes(form)) return `${match[1] ?? name} takes only ${allowed.join(', ')}`;
  return null;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** Every 'header:…' string in Mail's code, with where it is. */
function usedProperties(): { property: string; file: string }[] {
  return sourceFiles(MAIL).flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return [...text.matchAll(/['"`](header:[A-Za-z0-9-]+(?::as[A-Za-z]+)?(?::all)?)['"`]/g)].map((found) => ({ property: found[1] ?? '', file: path.relative(MAIL, file) }));
  });
}

describe('header property forms', () => {
  it('knows which forms the server takes', () => {
    expect(headerFormProblem('header:Received:asText:all')).toMatch(/Received takes only raw/);
    expect(headerFormProblem('header:Return-Path:asAddresses')).toMatch(/takes only raw/);
    expect(headerFormProblem('header:Subject:asAddresses')).toMatch(/takes only raw, text/);
    expect(headerFormProblem('header:list-unsubscribe:asText')).toMatch(/takes only raw, urls/);
    expect(headerFormProblem('header:X-Thing:asNumber')).toMatch(/unknown form/);
    for (const fine of ['header:Received:all', 'header:Return-Path', 'header:Received:asRaw:all', 'header:List-Id:asText', 'header:List-Unsubscribe:asURLs', 'header:X-Spam-Score:asText:all', 'header:Delivered-To:asAddresses:all', 'header:Message-ID:asMessageIds', 'header:Date:asDate']) {
      expect(headerFormProblem(fine), fine).toBeNull();
    }
  });

  it('every header property in the Mail code is one the server takes', () => {
    const used = usedProperties();
    // The reader alone asks for more than ten; far fewer means the scan broke.
    expect(used.length).toBeGreaterThan(10);
    const problems = used.flatMap(({ property, file }) => {
      const problem = headerFormProblem(property);
      return problem ? [`${file}: ${property}: ${problem}`] : [];
    });
    expect(problems).toEqual([]);
  });
});
