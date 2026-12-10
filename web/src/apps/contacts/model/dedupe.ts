// Finding the same person twice, and merging cards into one. Cards match on
// an email address, a phone number (last ten digits) or a full name of two or
// more words. A merge keeps the first card (its id, uid and every field it
// has) and adds what the others know that it doesn't.
import { cardName, emailsOf, foldText, isGroup, newKey, phonesOf, type Card, type CardDraft, type CardFields } from './card';
import { sameValue } from './patch';

export type MatchReason = 'email' | 'phone' | 'name';

export interface DuplicateSet {
  /** Card ids; the first is the suggested card to keep (the most complete). */
  readonly ids: readonly string[];
  readonly reasons: readonly MatchReason[];
}

export function phoneKey(number: string): string {
  const digits = number.replace(/\D/gu, '');
  return digits.length >= 7 ? digits.slice(-10) : '';
}

export function nameKey(card: CardFields): string {
  const words = foldText(cardName(card))
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean);
  return words.length >= 2 ? words.join(' ') : '';
}

/** Keys a card can match another on. */
export function matchKeys(card: CardFields): { key: string; reason: MatchReason }[] {
  const keys: { key: string; reason: MatchReason }[] = [];
  for (const address of emailsOf(card)) keys.push({ key: `e:${address.toLowerCase()}`, reason: 'email' });
  for (const number of phonesOf(card)) {
    const key = phoneKey(number);
    if (key) keys.push({ key: `p:${key}`, reason: 'phone' });
  }
  const name = nameKey(card);
  if (name) keys.push({ key: `n:${name}`, reason: 'name' });
  return keys;
}

/** How much a card knows: the most complete one is kept in a merge. */
export function richness(card: CardFields): number {
  let score = 0;
  for (const value of Object.values(card as Readonly<Record<string, unknown>>)) {
    if (value && typeof value === 'object') score += Math.max(1, Object.keys(value).length);
    else if (value) score += 1;
  }
  return score;
}

class Groups {
  readonly #parent = new Map<string, string>();

  find(id: string): string {
    let root = id;
    while (this.#parent.get(root) !== undefined && this.#parent.get(root) !== root) root = this.#parent.get(root) ?? root;
    this.#parent.set(id, root);
    return root;
  }

  join(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.#parent.set(rootB, rootA);
  }
}

/** Sets of cards that look like the same person or company (groups are left out). */
export function findDuplicates(cards: readonly Card[]): DuplicateSet[] {
  const byKey = new Map<string, string>();
  const groups = new Groups();
  const reasons = new Map<string, Set<MatchReason>>();
  const people = cards.filter((card) => !isGroup(card));
  for (const card of people) {
    for (const { key, reason } of matchKeys(card)) {
      const other = byKey.get(key);
      if (other === undefined) {
        byKey.set(key, card.id);
        continue;
      }
      groups.join(other, card.id);
      const pair = [other, card.id].sort((a, b) => a.localeCompare(b)).join(' ');
      reasons.set(pair, (reasons.get(pair) ?? new Set()).add(reason));
    }
  }
  const sets = new Map<string, Card[]>();
  for (const card of people) {
    const root = groups.find(card.id);
    sets.set(root, [...(sets.get(root) ?? []), card]);
  }
  return [...sets.values()]
    .filter((set) => set.length > 1)
    .map((set) => {
      const ordered = [...set].sort((a, b) => richness(b) - richness(a));
      const ids = ordered.map((card) => card.id);
      const found = new Set<MatchReason>();
      for (const [pair, why] of reasons) if (pair.split(' ').every((id) => ids.includes(id))) for (const reason of why) found.add(reason);
      return { ids, reasons: [...found] };
    });
}

type Entries = Readonly<Record<string, unknown>>;

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

const ENTRY_KEYS: Readonly<Record<string, (entry: Readonly<Record<string, unknown>>) => string>> = {
  emails: (entry) => text(entry.address).toLowerCase(),
  phones: (entry) => phoneKey(text(entry.number)) || text(entry.number),
  nicknames: (entry) => foldText(text(entry.name)),
  organizations: (entry) => foldText(text(entry.name)),
  titles: (entry) => foldText(text(entry.name)),
  notes: (entry) => text(entry.note).trim(),
  links: (entry) => text(entry.uri),
  calendars: (entry) => text(entry.uri),
  cryptoKeys: (entry) => text(entry.uri),
  onlineServices: (entry) => text(entry.uri) || text(entry.user),
  preferredLanguages: (entry) => text(entry.language),
};

/** What makes two entries of a map the same thing (an address, a number, a note's text). */
function entryKey(map: string, entry: unknown): string {
  const value = (entry ?? {}) as Readonly<Record<string, unknown>>;
  return ENTRY_KEYS[map]?.(value) ?? JSON.stringify(entry);
}

/** Maps whose entries are added together in a merge. */
export const MERGED_MAPS = [
  'emails',
  'phones',
  'addresses',
  'onlineServices',
  'links',
  'notes',
  'anniversaries',
  'organizations',
  'titles',
  'nicknames',
  'media',
  'preferredLanguages',
  'calendars',
  'cryptoKeys',
  'schedulingAddresses',
] as const;

/** Maps of flags joined in a merge. */
const MERGED_FLAGS = ['keywords', 'relatedTo', 'members'] as const;

function mergeMap(map: string, into: Entries | undefined, from: Entries | undefined, keyPrefix: string): Entries | undefined {
  if (!from) return into;
  const out: Record<string, unknown> = { ...into };
  const seen = new Set(Object.values(out).map((entry) => entryKey(map, entry)));
  for (const entry of Object.values(from)) {
    const key = entryKey(map, entry);
    if (seen.has(key) || (map === 'media' && Object.keys(out).length > 0)) continue;
    seen.add(key);
    out[newKey(keyPrefix, out)] = entry;
  }
  return out;
}

const SKIP = new Set<string>(['id', 'uid', 'created', 'updated', 'addressBookIds', ...MERGED_MAPS, ...MERGED_FLAGS]);

function mergeOne(merged: Record<string, unknown>, other: Readonly<Record<string, unknown>>): void {
  for (const map of MERGED_MAPS) {
    const result = mergeMap(map, merged[map] as Entries | undefined, other[map] as Entries | undefined, map.charAt(0));
    if (result && !sameValue(result, merged[map])) merged[map] = result;
  }
  for (const flags of MERGED_FLAGS) {
    if (other[flags]) merged[flags] = { ...(merged[flags] as object | undefined), ...(other[flags]) };
  }
  for (const [key, value] of Object.entries(other)) {
    if (!SKIP.has(key) && merged[key] === undefined && value !== undefined) merged[key] = value;
  }
}

/** One card from many: the first card plus what the others add. */
export function mergeCards(cards: readonly CardFields[]): CardDraft {
  const [keep, ...others] = cards;
  if (!keep) return {};
  const merged: Record<string, unknown> = { ...keep };
  for (const other of others) {
    mergeOne(merged, other as Readonly<Record<string, unknown>>);
    if (!cardName(merged) && cardName(other)) merged.name = other.name;
  }
  return merged;
}
