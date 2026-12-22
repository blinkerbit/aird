// Where references in a list are written, for the questions after a pick
// ("Give people here access?"): the line, seen by everyone who can open the
// list (its owner, the people and chats it's shared with, the members of its
// groups you can see, but not the people excepted) and the line's own people.
import type { RefPlace } from '@contracts/refs';
import type { ItemRecord, ListRecord } from '../../data/model';

/** Everyone who can open the list, as far as the reader can tell (a public list: only the people named on it). */
export function listPeople(list: ListRecord): string[] {
  const out = new Map<string, string>();
  const add = (name: string) => {
    if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), name);
  };
  add(list.organizer);
  for (const name of list.participants) add(name);
  const except = new Set((list.except ?? []).map((name) => name.toLowerCase()));
  for (const group of list.groups ?? []) {
    if (group.state !== 'ok') continue;
    for (const name of group.people ?? []) if (!except.has(name.toLowerCase())) add(name);
  }
  return [...out.values()];
}

export function linePlace(list: ListRecord, item: Pick<ItemRecord, 'id' | 'members'> | string): RefPlace {
  const id = typeof item === 'string' ? item : item.id;
  const members = typeof item === 'string' ? [] : item.members;
  return {
    kind: 'lists.item',
    id,
    title: list.title,
    // A copy shared on the line is sealed to the list's key when the list is end to end (kit/ref/share-e2ee.ts).
    space: `list:${list.id}`,
    people: () => [...listPeople(list), ...members],
    // Whether the reader may pass the item on is for that item's kind to say (its needsAccess).
    canShare: () => true,
  };
}
