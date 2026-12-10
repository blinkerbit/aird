// Words and dates for what a card holds: "Mobile", "Work", "17 May 1990 (36)".
import { t } from '@shell';
import type { Flags, PartialDate } from './model/card';
import type { EntryKindChoice } from './model/form';

interface Labelled {
  readonly contexts?: Flags;
  readonly features?: Flags;
  readonly label?: string;
  readonly pref?: number;
}

const FEATURE_KEYS: Readonly<Record<string, `contacts.${string}`>> = {
  mobile: 'contacts.kind.mobile',
  fax: 'contacts.kind.fax',
  pager: 'contacts.kind.pager',
  text: 'contacts.kind.text',
  video: 'contacts.kind.video',
  textphone: 'contacts.kind.textphone',
};

/** "Work", "Home", "Work mobile", or the entry's own label. */
export function kindLabel(entry: Labelled): string {
  if (entry.label?.trim()) return entry.label.trim();
  const words: string[] = [];
  if (entry.contexts?.work) words.push(t('contacts.kind.work'));
  if (entry.contexts?.private) words.push(t('contacts.kind.home'));
  for (const [feature, key] of Object.entries(FEATURE_KEYS)) if (entry.features?.[feature]) words.push(t(key));
  return words.join(' · ') || t('contacts.kind.other');
}

/** The kinds the editor offers for a phone, or for an email, website or address. */
export function kindOptions(phone: boolean): { value: EntryKindChoice; label: string }[] {
  const kinds: EntryKindChoice[] = phone ? ['mobile', 'work', 'home', 'fax', 'other', 'custom'] : ['work', 'home', 'other', 'custom'];
  return kinds.map((value) => ({ value, label: t(`contacts.kind.${value}`) }));
}

/** "17 May 1990", "17 May", or "May 1990". */
export function formatPartialDate(date: PartialDate, locale: string): string {
  if (date.month && date.day) {
    const year = date.year ?? 2000;
    const options: Intl.DateTimeFormatOptions = date.year ? { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' } : { day: 'numeric', month: 'long', timeZone: 'UTC' };
    return new Intl.DateTimeFormat(locale, options).format(Date.UTC(year, date.month - 1, date.day));
  }
  if (date.year && date.month) return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(date.year, date.month - 1, 1));
  return date.year ? String(date.year) : '';
}

export function monthName(month: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(Date.UTC(2000, month - 1, 1));
}

const ANNIVERSARY_KEYS: Readonly<Record<string, `contacts.${string}`>> = {
  birth: 'contacts.date.birthday',
  wedding: 'contacts.date.anniversary',
  death: 'contacts.date.death',
};

export function anniversaryLabel(kind: string | undefined, label: string | undefined): string {
  return label?.trim() || t(ANNIVERSARY_KEYS[kind ?? ''] ?? 'contacts.date.other');
}

/** A count in words: separate keys for one and many until the shell has plurals. */
export function countText(count: number, one: `contacts.${string}`, many: `contacts.${string}`): string {
  return count === 1 ? t(one, { count }) : t(many, { count });
}
