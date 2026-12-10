// Every message key the Files code uses has English text, that text only
// fills in placeholders the code passes, and the catalog has no text nothing
// uses. The test reads the source instead of running it, so it knows these
// shapes and no others:
//   t('files.…', {…}) (both arms of a ?: included), and the section's own
//     plural('files.…', n, {…}), which passes `count`
//   label: 'files.…' and title: 'files.…' (actions and the manifest), and any
//     property holding a 'files.a.b' key
//   `files.….${…}` templates, with the values TEMPLATE_VALUES lists
// Setting keys, action ids and reference kinds are a single word after
// "files." ('files.sort', 'files.open', 'files.path'), so they are never
// taken for messages. Messages may use plural forms:
// {count, plural, one {# item} other {# items}}.
import { describe, expect, it } from 'vitest';
import type { OpFailure } from './data/api';
import { CATEGORIES } from './data/kinds';

// web/tsconfig.json leaves out Node's types (app code mustn't lean on them),
// so the Node modules that read the files are loaded untyped and described here.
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

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, 'i18n/en.json'), 'utf8')) as Record<string, unknown>;
const PREFIX = 'files.';

const FAILURES: readonly OpFailure[] = ['exists', 'missing', 'denied', 'invalid', 'too_large', 'offline', 'failed'];

/** The values each `files.<prefix>${…}` template ends with, from the code that builds it. */
const TEMPLATE_VALUES: Readonly<Record<string, readonly string[]>> = {
  'files.category.': CATEGORIES,
  'files.type.': CATEGORIES,
  'files.failure.': FAILURES,
  'files.sort.': ['name', 'modified', 'size', 'kind'],
};

/** A key the code asks for, without the "files." the catalog leaves off. */
interface Use {
  readonly key: string;
  readonly where: string;
  /** The placeholders the call passes; null when the source can't tell. */
  readonly params: ReadonlySet<string> | null;
}

interface Template {
  readonly prefix: string;
  readonly where: string;
}

type Add = (key: string, index: number, params: ReadonlySet<string> | null) => void;

const QUOTES = new Set(["'", '"', '`']);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);

const byText = (a: string, b: string): number => a.localeCompare(b);

function sourceFiles(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

/** Index just past the comment that starts at `at`; `at` itself when none does. */
function skipComment(text: string, at: number): number {
  if (text.startsWith('//', at)) {
    const newline = text.indexOf('\n', at);
    return newline < 0 ? text.length : newline;
  }
  if (text.startsWith('/*', at)) {
    const close = text.indexOf('*/', at + 2);
    return close < 0 ? text.length : close + 2;
  }
  return at;
}

/** Index just past the string or template literal that starts at `at`. */
function skipQuoted(text: string, at: number): number {
  const quote = text.charAt(at);
  let i = at + 1;
  while (i < text.length) {
    const c = text.charAt(i);
    if (c === quote) return i + 1;
    if (c === '\\') i += 2;
    else if (quote === '`' && text.startsWith('${', i)) i = splitList(text, i + 1).end;
    else i += 1;
  }
  return i;
}

/** The top-level comma-separated parts inside the bracket at `open`, and the index just past its match. */
function splitList(text: string, open: number): { parts: string[]; end: number } {
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  let i = open;
  while (i < text.length) {
    const c = text.charAt(i);
    const skipped = QUOTES.has(c) ? skipQuoted(text, i) : skipComment(text, i);
    if (skipped !== i) {
      i = skipped;
      continue;
    }
    if (OPENERS.has(c)) depth += 1;
    if (CLOSERS.has(c)) depth -= 1;
    if (depth === 0 || (c === ',' && depth === 1)) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    if (depth === 0) return { parts, end: i + 1 };
    i += 1;
  }
  return { parts, end: i };
}

/** The names an object literal argument passes: none without an argument, null when it isn't a plain literal. */
function passedNames(argument: string | undefined): Set<string> | null {
  const text = argument?.trim() ?? '';
  if (!text) return new Set();
  if (!text.startsWith('{')) return null;
  const names = new Set<string>();
  for (const part of splitList(text, 0).parts) {
    const item = part.trim();
    const name = /^(['"]?)([A-Za-z_$][\w$]*)\1\s*(?::|$)/.exec(item)?.[2];
    if (item && (item.startsWith('...') || !name)) return null;
    if (name) names.add(name);
  }
  return names;
}

function scanCalls(text: string, add: Add): void {
  for (const call of text.matchAll(/(?<![\w$.])(t|plural)\(/g)) {
    const { parts } = splitList(text, call.index + call[0].length - 1);
    const plural = call[1] === 'plural';
    const passed = passedNames(plural ? parts[2] : parts[1]);
    const params = passed && plural ? new Set([...passed, 'count']) : passed;
    for (const literal of (parts[0] ?? '').matchAll(/(['"])(files\.[\w.]+)\1/g)) add(literal[2] ?? '', call.index, params);
  }
}

function scanProperties(text: string, add: Add): void {
  for (const match of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\??\s*:\s*(['"])(files\.[\w.]+)\2/g)) {
    // Two or more words after "files." make a message key; a single word only for labels and titles.
    const key = match[3] ?? '';
    if (key.split('.').length > 2 || match[1] === 'label' || match[1] === 'title') add(key, match.index, null);
  }
}

function scanTemplates(text: string, at: (index: number) => string): Template[] {
  return [...text.matchAll(/`(files\.[\w.]*)\$\{/g)].filter((match) => match[1]?.endsWith('.')).map((match) => ({ prefix: match[1] ?? '', where: at(match.index) }));
}

function scan(): { uses: Use[]; templates: Template[] } {
  const uses: Use[] = [];
  const templates: Template[] = [];
  for (const file of sourceFiles(HERE)) {
    const text = fs.readFileSync(file, 'utf8');
    const at = (index: number): string => `${path.relative(HERE, file)}:${text.slice(0, index).split('\n').length}`;
    const add: Add = (key, index, params) => uses.push({ key: key.slice(PREFIX.length), where: at(index), params });
    scanCalls(text, add);
    scanProperties(text, add);
    templates.push(...scanTemplates(text, at));
  }
  return { uses, templates };
}

/** The index of the '}' that closes the '{' at `open`, or -1. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === '{') depth += 1;
    else if (text[at] === '}') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
}

interface Found {
  readonly names: string[];
  readonly problems: string[];
}

/** A plural's forms (`one {…} other {…}`): each one's selector and text, or null when they don't parse. */
function pluralForms(text: string): { selector: string; text: string }[] | null {
  const forms: { selector: string; text: string }[] = [];
  let at = 0;
  for (;;) {
    while (text.charAt(at) === ' ') at += 1;
    if (at >= text.length) return forms;
    const brace = text.indexOf('{', at);
    const selector = brace < 0 ? '' : text.slice(at, brace).trim();
    if (!/^(=\d+|[a-z]+)$/.test(selector)) return null;
    const close = closing(text, brace);
    if (close < 0) return null;
    forms.push({ selector, text: text.slice(brace + 1, close) });
    at = close + 1;
  }
}

/** What one {…} holds: a name, or a plural with its own names inside. */
function inBraces(inner: string): Found {
  const plain = /^\s*([A-Za-z_]\w*)\s*$/.exec(inner);
  if (plain) return { names: [plain[1] ?? ''], problems: [] };
  const plural = /^\s*([A-Za-z_]\w*)\s*,\s*plural\s*,/.exec(inner);
  if (!plural) return { names: [], problems: [`{${inner}}`] };
  const name = plural[1] ?? '';
  const rest = inner.slice(plural[0].length);
  const forms = pluralForms(rest);
  if (!forms) return { names: [name], problems: [`{${name}, plural, …} has forms that don't parse`] };
  const found = forms.map((form) => placeholders(form.text));
  const problems = found.flatMap((item) => item.problems);
  if (!forms.some((form) => form.selector === 'other')) problems.push(`{${name}, plural, …} has no "other" form`);
  return { names: [name, ...found.flatMap((item) => item.names)], problems };
}

/** A message's placeholder names, the ones inside plural forms included; a problem for anything else in braces. */
function placeholders(text: string): Found {
  const names: string[] = [];
  const problems: string[] = [];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    const stray = text.indexOf('}', at);
    if (stray >= 0 && (open < 0 || stray < open)) problems.push('a } with no {');
    if (open < 0) break;
    const close = closing(text, open);
    if (close < 0) {
      problems.push('a { with no }');
      break;
    }
    const found = inBraces(text.slice(open + 1, close));
    names.push(...found.names);
    problems.push(...found.problems);
    at = close + 1;
  }
  return { names, problems };
}

function has(key: string): boolean {
  return typeof CATALOG[key] === 'string';
}

function missingForTemplate({ prefix, where }: Template): string[] {
  const key = prefix.slice(PREFIX.length);
  const values = TEMPLATE_VALUES[prefix];
  if (!values) return [`${key}…  (${where}): add its values to TEMPLATE_VALUES`];
  return values.filter((value) => !has(key + value)).map((value) => `${key}${value}  (${where})`);
}

function unpassed(use: Use): string[] {
  const params = use.params;
  const text = CATALOG[use.key];
  if (!params || typeof text !== 'string') return [];
  return placeholders(text)
    .names.filter((name) => !params.has(name))
    .map((name) => `${use.key}: {${name}} isn't passed at ${use.where}`);
}

describe('Files English catalog', () => {
  const { uses, templates } = scan();

  it('finds the keys in the source', () => {
    expect(uses.length).toBeGreaterThan(250);
    expect(templates.length).toBeGreaterThan(3);
  });

  it('has text for every key the code uses', () => {
    const missing = new Set<string>();
    for (const use of uses) if (!has(use.key)) missing.add(`${use.key}  (${use.where})`);
    for (const template of templates) for (const line of missingForTemplate(template)) missing.add(line);
    expect([...missing].sort(byText)).toEqual([]);
  });

  it('only fills in placeholders the calls pass', () => {
    expect([...new Set(uses.flatMap(unpassed))].sort(byText)).toEqual([]);
  });

  it('writes placeholders as plain names or plural forms', () => {
    const odd = Object.entries(CATALOG).flatMap(([key, text]) => (typeof text === 'string' ? placeholders(text).problems.map((problem) => `${key}: ${problem}`) : [`${key}: not text`]));
    expect(odd).toEqual([]);
  });

  it('has no text that nothing uses', () => {
    const used = new Set(uses.map((use) => use.key));
    const prefixes = templates.map((template) => template.prefix.slice(PREFIX.length));
    const unused = Object.keys(CATALOG).filter((key) => !used.has(key) && !prefixes.some((prefix) => key.startsWith(prefix)));
    expect([...unused].sort(byText)).toEqual([]);
  });
});
