// The list's filters: address book, group, category, search text and the
// facets (company, job title, place, email domain, birthday month, has email,
// phone or photo). Stalwart's /query can't filter on most of these, so the
// loaded cards are filtered here.
import { addressForm } from './address';
import { birthdayOf, domainOf, emailsOf, foldText, isGroup, keywordsOf, phonesOf, photoOf, primaryOrg, primaryTitle, searchText, values, type Card, type CardFields } from './card';

export type HasField = 'email' | 'phone' | 'photo';

export interface ListFilter {
  readonly text: string;
  /** Address book id; null for every book. */
  readonly book: string | null;
  /** Group card id. */
  readonly group: string | null;
  readonly category: string | null;
  readonly company: string | null;
  readonly title: string | null;
  readonly location: string | null;
  readonly domain: string | null;
  /** 1–12. */
  readonly birthdayMonth: number | null;
  readonly has: readonly HasField[];
}

export const NO_FILTER: ListFilter = {
  text: '',
  book: null,
  group: null,
  category: null,
  company: null,
  title: null,
  location: null,
  domain: null,
  birthdayMonth: null,
  has: [],
};

/** The facet filters set (not book, group, category or text): for the "Clear filters" button and its count. */
export function facetCount(filter: ListFilter): number {
  return [filter.company, filter.title, filter.location, filter.domain, filter.birthdayMonth].filter((value) => value !== null).length + filter.has.length;
}

/** Cities, regions and countries a card's addresses name. */
export function locationsOf(card: CardFields): string[] {
  const found = new Set<string>();
  for (const address of values(card.addresses)) {
    const form = addressForm(address);
    for (const part of [form.locality, form.region, form.country]) if (part.trim()) found.add(part.trim());
  }
  return [...found];
}

function has(card: CardFields, field: HasField): boolean {
  if (field === 'email') return emailsOf(card).length > 0;
  if (field === 'phone') return phonesOf(card).length > 0;
  return photoOf(card) !== null;
}

function sameText(a: string, b: string): boolean {
  return foldText(a.trim()) === foldText(b.trim());
}

function matchesFacets(card: CardFields, filter: ListFilter): boolean {
  if (filter.company !== null && !values(card.organizations).some((org) => sameText(org.name ?? '', filter.company ?? ''))) return false;
  if (filter.title !== null && !values(card.titles).some((title) => sameText(title.name, filter.title ?? ''))) return false;
  if (filter.location !== null && !locationsOf(card).some((place) => sameText(place, filter.location ?? ''))) return false;
  if (filter.domain !== null && !emailsOf(card).some((address) => domainOf(address) === filter.domain)) return false;
  if (filter.birthdayMonth !== null && birthdayOf(card)?.month !== filter.birthdayMonth) return false;
  return filter.has.every((field) => has(card, field));
}

/** Whether a card shows under the filter. `members` is the chosen group's member uids. */
export function matchesFilter(card: Card, filter: ListFilter, members: ReadonlySet<string> | null): boolean {
  if (filter.book !== null && card.addressBookIds?.[filter.book] !== true) return false;
  if (members && !members.has(card.uid ?? '') && !members.has(card.id)) return false;
  if (filter.category !== null && card.keywords?.[filter.category] !== true) return false;
  if (!matchesFacets(card, filter)) return false;
  const words = foldText(filter.text).split(/\s+/u).filter(Boolean);
  if (!words.length) return true;
  const text = searchText(card);
  return words.every((word) => text.includes(word) || text.includes(word.replace(/[^\d+]/gu, '') || '\u0000'));
}

export interface Facet {
  readonly value: string;
  readonly count: number;
}

function tally(cards: readonly CardFields[], pick: (card: CardFields) => readonly string[], locale: string): Facet[] {
  const counts = new Map<string, { value: string; count: number }>();
  for (const card of cards) {
    const seen = new Set<string>();
    for (const value of pick(card)) {
      const key = foldText(value.trim());
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const entry = counts.get(key) ?? { value: value.trim(), count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    }
  }
  const compare = new Intl.Collator(locale, { sensitivity: 'base' });
  return [...counts.values()].sort((a, b) => b.count - a.count || compare.compare(a.value, b.value));
}

export interface Facets {
  readonly companies: Facet[];
  readonly titles: Facet[];
  readonly locations: Facet[];
  readonly domains: Facet[];
  /** Months (1–12) with birthdays, as strings. */
  readonly months: Facet[];
  readonly categories: Facet[];
}

/** Values to offer in the filter menus, most common first. */
export function facetsOf(cards: readonly CardFields[], locale: string): Facets {
  const people = cards.filter((card) => !isGroup(card));
  return {
    companies: tally(people, (card) => values(card.organizations).map((org) => org.name ?? ''), locale),
    titles: tally(people, (card) => values(card.titles).map((title) => title.name), locale),
    locations: tally(people, locationsOf, locale),
    domains: tally(people, (card) => emailsOf(card).map(domainOf), locale),
    months: tally(
      people,
      (card) => {
        const month = birthdayOf(card)?.month;
        return month ? [String(month)] : [];
      },
      locale,
    ).sort((a, b) => Number(a.value) - Number(b.value)),
    categories: tally(cards, keywordsOf, locale),
  };
}

/** Company and title for the second line of a row ("Designer, Client Example Ltd"). */
export function workLine(card: CardFields): string {
  return [primaryTitle(card), primaryOrg(card)].filter(Boolean).join(', ');
}
