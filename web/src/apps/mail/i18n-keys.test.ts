// Every message key the Mail code uses has English text, and that text only
// fills in placeholders the code passes. The test reads the source instead of
// running it, so it knows these shapes and no others:
//   t('mail.…', {…}) and plural('mail.…', n, {…}), both arms of a ?: included
//   label: 'mail.…' (action, field and menu definitions), and any property
//     holding a 'mail.a.b' key (empty states, the sender lists' wording)
//   'mail.…' as MessageKey
//   options('mail.…', ['a', 'b'] as const) on the settings pages
//   `mail.….${…}` templates, with the values TEMPLATE_VALUES lists
// Setting keys, action ids, timer kinds and the like are a single word after
// "mail." ('mail.sort', 'mail.archive') and turn up in other shapes, so they
// are never taken for messages.
import { describe, expect, it } from 'vitest';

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
const PREFIX = 'mail.';

/** The values each `mail.<prefix>${…}` template ends with, from the code that builds it. */
const TEMPLATE_VALUES: Readonly<Record<string, readonly string[]>> = {
  'mail.action.': ['archive', 'delete', 'read', 'star', 'spam', 'tag', 'pin', 'snooze', 'move'],
  'mail.compose.priority.': ['high', 'normal', 'low'],
  'mail.density.': ['xcompact', 'compact', 'regular', 'nopics', 'comfortable'],
  'mail.folder.default.': ['archive', 'trash', 'junk', 'snoozed'],
  'mail.group.': ['today', 'yesterday', 'weekday', 'lastWeek', 'lastMonth', 'older', 'pinned', 'unread', 'rest'],
  'mail.role.': ['inbox', 'snoozed', 'drafts', 'scheduled', 'sent', 'archive', 'important', 'memos', 'junk', 'trash'],
  'mail.rules.does.importance.': ['high', 'normal', 'low'],
  'mail.settings.listAction.': ['archive', 'delete', 'read', 'star', 'spam', 'tag', 'pin', 'snooze', 'move', 'none'],
  'mail.settings.page.': ['list', 'reading', 'writing', 'addresses', 'templates', 'rules', 'vacation', 'senders', 'masked', 'tags', 'notifications', 'io'],
  'mail.shape.': ['stacked', 'oneline', 'columns'],
  'mail.sort.': ['newest', 'oldest', 'unread', 'starred', 'sender', 'subject', 'size'],
  'mail.tags.colour.': ['neutral', 'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'teal', 'cyan', 'blue', 'indigo', 'violet', 'purple', 'pink', 'rose'],
  'mail.tags.show.': ['show', 'unread', 'hide'],
  'mail.translate.': ['unsupported', 'same', 'unavailable'],
  'mail.view.': ['inboxes', 'sent', 'drafts', 'trash', 'archive', 'junk', 'all', 'unread', 'starred', 'scheduled', 'snoozed'],
};

/** A key the code asks for, without the "mail." the catalog leaves off. */
interface Use {
  readonly key: string;
  readonly where: string;
  /** How it's looked up: by t(), by plural() (needs "<key>.other"), or unknown (either will do). */
  readonly via: 't' | 'plural' | 'either';
  /** The placeholders the call passes; null when the source can't tell. */
  readonly params: ReadonlySet<string> | null;
}

interface Template {
  readonly prefix: string;
  readonly where: string;
}

type Add = (key: string, index: number, via: Use['via'], params: ReadonlySet<string> | null) => void;

const PLACEHOLDER = /\{([^{}]*)\}/g;
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const PLURAL_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;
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
    const via = call[1] === 'plural' ? 'plural' : 't';
    const params = passedNames(via === 'plural' ? parts[2] : parts[1]);
    for (const literal of (parts[0] ?? '').matchAll(/(['"])(mail\.[\w.]+)\1/g)) add(literal[2] ?? '', call.index, via, params);
  }
}

function scanProperties(text: string, add: Add): void {
  for (const match of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\??\s*:\s*(['"])(mail\.[\w.]+)\2/g)) {
    // Two or more words after "mail." make a message key; a single word only for labels and titles.
    const key = match[3] ?? '';
    if (key.split('.').length > 2 || match[1] === 'label' || match[1] === 'title') add(key, match.index, 'either', null);
  }
}

function scanCasts(text: string, add: Add): void {
  for (const match of text.matchAll(/(['"])(mail\.[\w.]+)\1\s+as\s+MessageKey\b/g)) add(match[2] ?? '', match.index, 'either', null);
}

function scanOptions(text: string, add: Add): void {
  for (const match of text.matchAll(/\boptions\(\s*(['"])(mail\.[\w.]+)\1\s*,\s*\[([^\]]*)\]/g)) {
    for (const value of (match[3] ?? '').matchAll(/(['"])([\w-]+)\1/g)) add(`${match[2] ?? ''}.${value[2] ?? ''}`, match.index, 't', new Set());
  }
}

function scanTemplates(text: string, at: (index: number) => string): Template[] {
  return [...text.matchAll(/`(mail\.[\w.]*)\$\{/g)].filter((match) => match[1]?.endsWith('.')).map((match) => ({ prefix: match[1] ?? '', where: at(match.index) }));
}

function scan(): { uses: Use[]; templates: Template[] } {
  const uses: Use[] = [];
  const templates: Template[] = [];
  for (const file of sourceFiles(HERE)) {
    const text = fs.readFileSync(file, 'utf8');
    const at = (index: number): string => `${path.relative(HERE, file)}:${text.slice(0, index).split('\n').length}`;
    const add: Add = (key, index, via, params) => uses.push({ key: key.slice(PREFIX.length), where: at(index), via, params });
    scanCalls(text, add);
    scanProperties(text, add);
    scanCasts(text, add);
    scanOptions(text, add);
    templates.push(...scanTemplates(text, at));
  }
  return { uses, templates };
}

function has(key: string): boolean {
  return typeof CATALOG[key] === 'string';
}

function placeholdersIn(text: unknown): string[] {
  return typeof text === 'string' ? [...text.matchAll(PLACEHOLDER)].map((match) => match[1] ?? '') : [];
}

/** The catalog entry a use needs, or null when it has one. */
function missingFor(use: Use): string | null {
  if (use.via === 'plural') return has(`${use.key}.other`) ? null : `${use.key}.other`;
  if (use.via === 't') return has(use.key) ? null : use.key;
  return has(use.key) || has(`${use.key}.other`) ? null : use.key;
}

function missingForTemplate({ prefix, where }: Template): string[] {
  const key = prefix.slice(PREFIX.length);
  const values = TEMPLATE_VALUES[prefix];
  if (!values) return Object.keys(CATALOG).some((name) => name.startsWith(key)) ? [] : [`${key}…  (${where})`];
  return values.filter((value) => !has(key + value) && !has(`${key}${value}.other`)).map((value) => `${key}${value}  (${where})`);
}

function unpassedPlaceholders(use: Use): string[] {
  const params = use.params;
  if (!params) return [];
  const allowed = use.via === 'plural' ? new Set([...params, 'count']) : params;
  const forms = use.via === 'plural' ? PLURAL_FORMS.map((form) => `${use.key}.${form}`) : [use.key];
  return forms.flatMap((form) => placeholdersIn(CATALOG[form]).filter((name) => !allowed.has(name)).map((name) => `${form}: {${name}} isn't passed at ${use.where}`));
}

function oddText([key, text]: [string, unknown]): string[] {
  if (typeof text !== 'string') return [`${key}: not text`];
  const odd = placeholdersIn(text).filter((name) => !IDENTIFIER.test(name)).map((name) => `${key}: {${name}}`);
  const stray = /[{}]/.test(text.replace(/\{[A-Za-z_]\w*\}/g, '')) ? [`${key}: a brace that isn't part of a placeholder`] : [];
  return [...odd, ...stray];
}

describe('Mail English catalog', () => {
  const { uses, templates } = scan();

  it('finds the keys in the source', () => {
    expect(uses.length).toBeGreaterThan(500);
    expect(templates.length).toBeGreaterThan(10);
  });

  it('has text for every key the code uses', () => {
    const missing = new Set<string>();
    for (const use of uses) {
      const key = missingFor(use);
      if (key) missing.add(`${key}  (${use.where})`);
    }
    for (const template of templates) for (const line of missingForTemplate(template)) missing.add(line);
    expect([...missing].sort(byText)).toEqual([]);
  });

  it('only fills in placeholders the calls pass', () => {
    expect([...new Set(uses.flatMap(unpassedPlaceholders))].sort(byText)).toEqual([]);
  });

  it('writes placeholders as plain names', () => {
    expect(Object.entries(CATALOG).flatMap(oddText)).toEqual([]);
  });
});
