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

const FALLBACK = 'en';
const active = signal<Loaded>({});
const fallback = signal<Loaded>({});
let language = FALLBACK;

async function loadAll(lang: string): Promise<Loaded> {
  const loaders = catalogs[lang] ?? {};
  const entries = await Promise.all(
    Object.entries(loaders).map(async ([space, load]) => [space, (await load()).default] as const),
  );
  return Object.fromEntries(entries);
}

/** Load a language (and English underneath it). Components re-render when done. */
export async function setLanguage(lang: string): Promise<void> {
  const known = lang in catalogs ? lang : FALLBACK;
  language = known;
  const [base, chosen] = await Promise.all([
    Object.keys(fallback.value).length ? fallback.value : loadAll(FALLBACK),
    known === FALLBACK ? null : loadAll(known),
  ]);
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
