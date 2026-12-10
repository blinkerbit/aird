// Plural messages until the shared formatter handles "{count, plural, …}":
// the catalog holds "<key>.one", "<key>.other" (and other CLDR forms), and
// this picks the right one for the language.
import type { MessageKey } from '@contracts/ui';
import { currentLanguage } from '@lib/i18n';
import { t } from '@shell';

const rules = new Map<string, Intl.PluralRules>();

function category(count: number): Intl.LDMLPluralRule {
  const language = currentLanguage();
  let rule = rules.get(language);
  if (!rule) {
    rule = new Intl.PluralRules(language);
    rules.set(language, rule);
  }
  return rule.select(count);
}

/** t() with the plural form for `count` (also passed as {count}). */
export function plural(key: string, count: number, params: Readonly<Record<string, string | number>> = {}): string {
  const values = { ...params, count };
  const exact = `${key}.${category(count)}` as MessageKey;
  const text = t(exact, values);
  return text === exact ? t(`${key}.other` as MessageKey, values) : text;
}
