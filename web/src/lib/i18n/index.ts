// Translation. Every visible string goes through t('<namespace>.<name>').
// Catalogs are web/src/i18n/<lang>.json (namespace 'core', keys used without a
// prefix match there) and web/src/apps/<id>/i18n/<lang>.json (namespace <id>).
// English is the fallback for any key a language lacks.
//
// Messages may contain {name} placeholders and plural forms, ICU style:
//   "{count, plural, =0 {No events} one {# event} other {# events}}"
// '#' is the number, formatted for the language; =N matches exactly, then the
// language's plural category (zero, one, two, few, many, other), then other.
import { signal } from '@preact/signals';
import type { MessageKey } from '@contracts/ui';
import { type Catalog, catalogs } from './catalogs.generated';

type Loaded = Readonly<Record<string, Catalog>>;

export interface LanguageOptions {
  /**
   * Load only these namespaces. Guest pages name theirs, e.g.
   * ['core', 'public-booking'], instead of fetching every section's catalog.
   * Default: all.
   */
  readonly spaces?: readonly string[];
}

const FALLBACK = 'en';
/**
 * Namespaces left out of the default load, because few people need them and
 * the shell waits for every catalog before its first paint. Their section
 * calls loadStrings() before showing anything (keys: only for people with the
 * 'e2ee' flag, see apps/keys/AlwaysOn).
 */
const LAZY: ReadonlySet<string> = new Set(['keys']);
/**
 * Guest pages' namespaces (public-<id>) are never in the app's default load:
 * guest pages name theirs (LanguageOptions.spaces). The share section shows
 * its guest page's P2P screen inside the app, so 'public-share' still loads.
 */
const IN_APP_PUBLIC: ReadonlySet<string> = new Set(['public-share']);
const isLazy = (space: string) => LAZY.has(space) || (space.startsWith('public-') && !IN_APP_PUBLIC.has(space));
/** Lazy namespaces asked for so far; a later setLanguage() loads them too. */
const wanted = new Set<string>();
let lastOptions: LanguageOptions = {};
const active = signal<Loaded>({});
const fallback = signal<Loaded>({});
let language = FALLBACK;
/** Catalogs fetched so far: language -> namespace -> messages. */
const fetched = new Map<string, Map<string, Catalog>>();

async function load(lang: string, spaces: readonly string[] | undefined): Promise<Loaded> {
  const loaders = Object.hasOwn(catalogs, lang) ? (catalogs[lang] ?? {}) : {};
  const have = fetched.get(lang) ?? new Map<string, Catalog>();
  fetched.set(lang, have);
  const names = Object.keys(loaders).filter((space) => (spaces ? spaces.includes(space) : !isLazy(space) || wanted.has(space)));
  await Promise.all(
    names.map(async (space) => {
      const loader = loaders[space];
      if (!have.has(space) && loader) have.set(space, (await loader()).default);
    }),
  );
  return Object.fromEntries(names.flatMap((space) => {
    const catalog = have.get(space);
    return catalog ? [[space, catalog] as const] : [];
  }));
}

/** Load a language (and English underneath it). Components re-render when done. */
export async function setLanguage(lang: string, options: LanguageOptions = {}): Promise<void> {
  const known = Object.hasOwn(catalogs, lang) ? lang : FALLBACK;
  language = known;
  lastOptions = options;
  const [base, chosen] = await Promise.all([load(FALLBACK, options.spaces), known === FALLBACK ? null : load(known, options.spaces)]);
  if (language !== known) return; // a later call won
  fallback.value = base;
  active.value = chosen ?? base;
}

/**
 * Load lazy namespaces (see LAZY) for the current language and English, then
 * re-render. Resolves at once when they are already loaded.
 */
export async function loadStrings(...spaces: readonly string[]): Promise<void> {
  const missing = spaces.filter((space) => !wanted.has(space) || !active.value[space]);
  if (!missing.length) return;
  for (const space of missing) wanted.add(space);
  if (lastOptions.spaces) return; // a guest page named its namespaces itself
  const known = language;
  const [base, chosen] = await Promise.all([load(FALLBACK, missing), known === FALLBACK ? null : load(known, missing)]);
  if (language !== known) return; // setLanguage() ran meanwhile and loaded them
  fallback.value = { ...fallback.value, ...base };
  active.value = { ...active.value, ...(chosen ?? base) };
}

/** Every namespace left out of the default load (tests load them all). */
export function lazySpaces(): string[] {
  return Object.keys(catalogs[FALLBACK] ?? {}).filter(isLazy);
}

export function currentLanguage(): string {
  return language;
}

/**
 * The message for `key` in the current language, with {placeholders} filled.
 * Reading it inside a component subscribes that component to language changes.
 * Unknown keys come back as the key itself, so they are easy to spot.
 */
export function t(key: MessageKey, params?: Readonly<Record<string, string | number>>): string {
  const dot = key.indexOf('.');
  const space = key.slice(0, dot);
  const name = key.slice(dot + 1);
  const text =
    active.value[space]?.[name] ??
    fallback.value[space]?.[name] ??
    active.value.core?.[key] ??
    fallback.value.core?.[key] ??
    key;
  if (!params) return text;
  return formatMessage(text, params, language);
}

type Params = Readonly<Record<string, string | number>>;

const pluralRules = new Map<string, Intl.PluralRules>();
const numberFormats = new Map<string, Intl.NumberFormat>();

function rulesFor(lang: string): Intl.PluralRules {
  let found = pluralRules.get(lang);
  if (!found) {
    found = new Intl.PluralRules(lang);
    pluralRules.set(lang, found);
  }
  return found;
}

function numberFor(lang: string): Intl.NumberFormat {
  let found = numberFormats.get(lang);
  if (!found) {
    found = new Intl.NumberFormat(lang);
    numberFormats.set(lang, found);
  }
  return found;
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

/** A plural form's choices: `=0 {…} one {…} other {…}` → selector → message. */
function choices(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const selector = /\s*(=\d+|[a-z]+)\s*\{/y;
  let at = 0;
  for (;;) {
    selector.lastIndex = at;
    const match = selector.exec(text);
    if (!match) break;
    const open = selector.lastIndex - 1;
    const close = closing(text, open);
    if (close < 0) break;
    found.set(match[1] ?? '', text.slice(open + 1, close));
    at = close + 1;
  }
  return found;
}

/** '#' outside nested braces (a nested plural has its own). */
function hashes(text: string, number: string): string {
  let depth = 0;
  let out = '';
  for (const char of text) {
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    out += char === '#' && depth === 0 ? number : char;
  }
  return out;
}

function placeholder(inner: string, whole: string, params: Params, lang: string): string {
  const plain = /^\s*(\w+)\s*$/.exec(inner);
  if (plain) {
    const name = plain[1] ?? '';
    return Object.hasOwn(params, name) ? String(params[name]) : whole;
  }
  const plural = /^\s*(\w+)\s*,\s*plural\s*,/.exec(inner);
  const name = plural?.[1] ?? '';
  if (!plural || !Object.hasOwn(params, name)) return whole;
  const value = Number(params[name]);
  const options = choices(inner.slice(plural[0].length));
  const chosen = options.get(`=${value}`) ?? options.get(rulesFor(lang).select(value)) ?? options.get('other');
  if (chosen === undefined) return whole;
  return formatMessage(hashes(chosen, numberFor(lang).format(value)), params, lang);
}

/** Fill a message's {placeholders} and plural forms (see the top of this file). */
export function formatMessage(text: string, params: Params, lang = language): string {
  let out = '';
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('{', at);
    if (open < 0) break;
    const close = closing(text, open);
    if (close < 0) break;
    out += text.slice(at, open) + placeholder(text.slice(open + 1, close), text.slice(open, close + 1), params, lang);
    at = close + 1;
  }
  return out + text.slice(at);
}
