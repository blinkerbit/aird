// Sorting and A–Z grouping. Stalwart sorts cards only by date, so names are
// ordered here with the locale's collation ("Ä" next to "A" in German, after
// "Z" in Swedish).
import { cardName, foldText, givenName, surname, type CardFields } from './card';

export type SortBy = 'first' | 'last';

const collators = new Map<string, Intl.Collator>();

export function collator(locale: string): Intl.Collator {
  let found = collators.get(locale);
  if (!found) {
    found = new Intl.Collator(locale, { sensitivity: 'base', numeric: true, ignorePunctuation: true });
    collators.set(locale, found);
  }
  return found;
}

/** The text a card sorts by: "given surname" or "surname, given"; else its display name. */
export function sortKey(card: CardFields, by: SortBy): string {
  const given = givenName(card);
  const family = surname(card);
  if (by === 'last' && family) return given ? `${family} ${given}` : family;
  if (by === 'first' && given) return family ? `${given} ${family}` : given;
  const name = cardName(card);
  if (by === 'last' && !family && name && card.kind !== 'org' && card.kind !== 'group') {
    // Only a full name: guess the surname as its last word ("Ben Brooks" files under B for Brooks).
    const words = name.trim().split(/\s+/u);
    if (words.length > 1 && words.every((word) => /^\p{L}/u.test(word))) return `${words.at(-1)} ${words.slice(0, -1).join(' ')}`;
  }
  return name;
}

/** The letter a key files under: its first letter without accents, or '#' for digits, symbols and nothing. */
export function letterOf(key: string): string {
  const first = [...foldText(key.trim())][0] ?? '';
  if (!first) return '#';
  if (/\p{L}/u.test(first)) return first.toLocaleUpperCase();
  return '#';
}

export interface Sorted<T> {
  readonly item: T;
  readonly key: string;
  readonly letter: string;
}

/** Cards in name order; cards without any name go last. */
export function sortCards<T extends CardFields>(cards: readonly T[], by: SortBy, locale: string): Sorted<T>[] {
  const compare = collator(locale);
  return cards
    .map((item) => {
      const key = sortKey(item, by);
      return { item, key, letter: letterOf(key) };
    })
    .sort((a, b) => {
      if (!a.key !== !b.key) return a.key ? -1 : 1;
      if (a.letter === '#' && b.letter !== '#') return 1;
      if (b.letter === '#' && a.letter !== '#') return -1;
      return compare.compare(a.key, b.key);
    });
}

export interface LetterGroup {
  readonly letter: string;
  /** Index of the group's first card in the sorted list. */
  readonly start: number;
  readonly count: number;
}

export function letterGroups(sorted: readonly { readonly letter: string }[]): LetterGroup[] {
  const groups: LetterGroup[] = [];
  sorted.forEach((entry, index) => {
    const last = groups.at(-1);
    if (last?.letter === entry.letter) groups[groups.length - 1] = { ...last, count: last.count + 1 };
    else groups.push({ letter: entry.letter, start: index, count: 1 });
  });
  return groups;
}
