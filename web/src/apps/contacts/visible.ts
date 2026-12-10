// The cards the list shows: filtered, then sorted and grouped by letter.
import { useMemo } from 'preact/hooks';
import { useContacts } from './context';
import { isGroup, type Card } from './model/card';
import { matchesFilter } from './model/filters';
import { sortCards, type Sorted } from './model/sort';

/** Member keys of a group: uids (and card ids, for members added before they had one). */
export function memberSet(group: Card | null | undefined): Set<string> | null {
  if (!group) return null;
  return new Set(Object.keys(group.members ?? {}).filter((key) => group.members?.[key]));
}

export function useVisible(): Sorted<Card>[] {
  const { cards, ui, sortBy, locale } = useContacts();
  const filter = ui.filter.value;
  const group = filter.group ? cards.byId.get(filter.group) : null;
  const members = useMemo(() => memberSet(group), [group]);
  return useMemo(
    () => sortCards(cards.cards.filter((card) => !isGroup(card) && matchesFilter(card, filter, members)), sortBy, locale),
    [cards.cards, filter, members, sortBy, locale],
  );
}

/** Cards a group lists, sorted by name; members not in this account are left out. */
export function membersOf(group: Card, byUid: ReadonlyMap<string, Card>, byId: ReadonlyMap<string, Card>): Card[] {
  const found: Card[] = [];
  for (const key of memberSet(group) ?? []) {
    const card = byUid.get(key) ?? byId.get(key) ?? byUid.get(key.replace(/^urn:uuid:/u, ''));
    if (card) found.push(card);
  }
  return found;
}
