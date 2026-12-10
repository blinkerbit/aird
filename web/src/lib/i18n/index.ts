// Translation. Every visible string goes through t('<namespace>.<name>').
// Catalogs are web/src/i18n/<lang>.json (namespace 'core', keys used without a
// prefix match there) and web/src/apps/<id>/i18n/<lang>.json (namespace <id>).
// English is the fallback for any key a language lacks.
//
// Messages may contain {name} placeholders. Plural forms ("{count, plural, …}")
// arrive with the foundation's full formatter.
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
const active = signal<Loaded>({});
const fallback = signal<Loaded>({});
let language = FALLBACK;
/** Catalogs fetched so far: language -> namespace -> messages. */
const fetched = new Map<string, Map<string, Catalog>>();

async function load(lang: string, spaces: readonly string[] | undefined): Promise<Loaded> {
  const loaders = Object.hasOwn(catalogs, lang) ? (catalogs[lang] ?? {}) : {};
  const have = fetched.get(lang) ?? new Map<string, Catalog>();
  fetched.set(lang, have);
  const names = Object.keys(loaders).filter((space) => !spaces || spaces.includes(space));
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
  const [base, chosen] = await Promise.all([load(FALLBACK, options.spaces), known === FALLBACK ? null : load(known, options.spaces)]);
  if (language !== known) return; // a later call won
  fallback.value = base;
  active.value = chosen ?? base;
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
  return text.replace(/\{(\w+)\}/g, (whole, param: string) =>
    Object.hasOwn(params, param) ? String(params[param]) : whole,
  );
}
