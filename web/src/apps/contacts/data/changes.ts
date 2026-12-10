// Every change Contacts makes to cards goes through here: one engine change
// each, labelled for the waiting list, with only the fields that changed.
import { getEngine, isEngineError, type ChangeHandle } from '@engine';
import { newUid, pathKey, type Card, type CardDraft } from '../model/card';
import { mergeCards } from '../model/dedupe';
import { diffCard } from '../model/patch';
import { cardWhere } from './cards';

/** How long a delete or merge waits before it is sent, so Undo cancels it outright. */
export const UNDO_MS = 8000;

type Patch = Record<string, unknown>;

const SERVER_FIELDS = new Set(['id', 'created', 'updated']);

/** A card as it may be sent back in a create (no server-set fields). */
export function asDraft(card: CardDraft): CardDraft {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(card)) if (!SERVER_FIELDS.has(key)) out[key] = value;
  return out;
}

let created = 0;

/** A creation id no other waiting change uses (the waiting card shows as "#" + it). */
export function creationId(prefix = 'c'): string {
  created += 1;
  return `${prefix}${Date.now().toString(36)}${created.toString(36)}`;
}

export interface Created {
  readonly handle: ChangeHandle;
  /** The card's id until the server confirms it. */
  readonly pendingId: string;
  /** Resolves with the server's id. */
  readonly id: Promise<string | null>;
}

export function createCard(account: string, draft: CardDraft, label: string): Created {
  const key = creationId();
  const handle = getEngine().change({ ...cardWhere(account), create: { [key]: { ...asDraft(draft), uid: draft.uid ?? newUid() } }, label });
  return { handle, pendingId: `#${key}`, id: handle.done.then((outcome) => outcome.created[key] ?? null) };
}

/** Save an edit; null when nothing changed. */
export function updateCard(account: string, before: Card, after: CardDraft, label: string): ChangeHandle | null {
  const patch = diffCard(before, after);
  if (!Object.keys(patch).length) return null;
  return getEngine().change({ ...cardWhere(account), update: { [before.id]: patch }, label });
}

export function patchCards(account: string, update: Readonly<Record<string, Patch>>, label: string): ChangeHandle | null {
  if (!Object.keys(update).length) return null;
  return getEngine().change({ ...cardWhere(account), update, label });
}

/** Turn one flag of a map (keywords, members) on or off, creating the map when the card has none. */
export function flagPatch(card: Card, field: 'keywords' | 'members' | 'addressBookIds', key: string, on: boolean): Patch | null {
  const map = card[field];
  if (on === (map?.[key] === true)) return null;
  if (!map) return { [field]: { [key]: true } };
  return { [`${field}/${pathKey(key)}`]: on ? true : null };
}

function flagUpdates(cards: readonly Card[], field: 'keywords' | 'members', key: string, on: boolean): Record<string, Patch> {
  const update: Record<string, Patch> = {};
  for (const card of cards) {
    const patch = flagPatch(card, field, key, on);
    if (patch) update[card.id] = patch;
  }
  return update;
}

export function setCategory(account: string, cards: readonly Card[], word: string, on: boolean, label: string): ChangeHandle | null {
  return patchCards(account, flagUpdates(cards, 'keywords', word, on), label);
}

/** Rename a category on every card that has it. */
export function renameCategory(account: string, cards: readonly Card[], from: string, to: string, label: string): ChangeHandle | null {
  const update: Record<string, Patch> = {};
  for (const card of cards) {
    if (card.keywords?.[from] !== true || from === to) continue;
    update[card.id] = { [`keywords/${pathKey(from)}`]: null, [`keywords/${pathKey(to)}`]: true };
  }
  return patchCards(account, update, label);
}

export function moveCards(account: string, cards: readonly Card[], book: string, label: string): ChangeHandle | null {
  const update: Record<string, Patch> = {};
  for (const card of cards) if (!(card.addressBookIds?.[book] === true && Object.keys(card.addressBookIds).length === 1)) update[card.id] = { addressBookIds: { [book]: true } };
  return patchCards(account, update, label);
}

/** The uid a group lists for a card (cards without one are given one first). */
export function memberKey(card: Card): string {
  return card.uid ?? card.id;
}

export function setMembers(account: string, group: Card, cards: readonly Card[], on: boolean, label: string): ChangeHandle | null {
  const members: Record<string, boolean> = { ...group.members };
  for (const card of cards) {
    if (on) members[memberKey(card)] = true;
    else members[memberKey(card)] = false;
  }
  const next = Object.fromEntries(Object.entries(members).filter(([, value]) => value));
  return patchCards(account, { [group.id]: { members: next } }, label);
}

export function createGroup(account: string, book: string, name: string, members: readonly Card[], label: string): Created {
  return createCard(
    account,
    {
      '@type': 'Card',
      version: '1.0',
      kind: 'group',
      name: { full: name },
      addressBookIds: { [book]: true },
      members: Object.fromEntries(members.map((card) => [memberKey(card), true])),
    },
    label,
  );
}

export interface Undoable {
  readonly handle: ChangeHandle;
  /** Cancel while it waits; after it was sent, put everything back as it was. */
  readonly undo: () => Promise<void>;
}

async function undoOr(handle: ChangeHandle, restore: () => Promise<void>): Promise<void> {
  try {
    await handle.undo();
  } catch (error) {
    if (!isEngineError(error)) throw error;
    await restore();
  }
}

async function recreate(account: string, cards: readonly Card[], label: string): Promise<void> {
  if (!cards.length) return;
  const create = Object.fromEntries(cards.map((card) => [creationId('r'), asDraft(card)]));
  await getEngine().change({ ...cardWhere(account), create, label }).done;
}

export function deleteCards(account: string, cards: readonly Card[], label: string): Undoable {
  const handle = getEngine().change({ ...cardWhere(account), destroy: cards.map((card) => card.id), holdMs: UNDO_MS, label });
  return { handle, undo: () => undoOr(handle, () => recreate(account, cards, label)) };
}

function memberUpdates(groups: readonly Card[], drop: ReadonlySet<string>, add: string | null): Record<string, Patch> {
  const update: Record<string, Patch> = {};
  for (const group of groups) {
    const keys = Object.keys(group.members ?? {}).filter((key) => group.members?.[key]);
    if (!keys.some((key) => drop.has(key))) continue;
    const next: Record<string, boolean> = Object.fromEntries(keys.filter((key) => !drop.has(key)).map((key) => [key, true]));
    if (add) next[add] = true;
    update[group.id] = { members: next };
  }
  return update;
}

/** Merge `others` into `keep`: one change that updates it, points groups at it and deletes the rest. */
export function mergeInto(account: string, keep: Card, others: readonly Card[], groups: readonly Card[], label: string): Undoable {
  const merged = mergeCards([keep, ...others]);
  const update: Record<string, Patch> = {};
  const patch = diffCard(keep, merged);
  if (Object.keys(patch).length) update[keep.id] = patch;
  const otherKeys = new Set(others.map(memberKey));
  Object.assign(update, memberUpdates(groups, otherKeys, memberKey(keep)));
  const handle = getEngine().change({ ...cardWhere(account), update, destroy: others.map((card) => card.id), holdMs: UNDO_MS, label });
  const restore = async () => {
    await recreate(account, others, label);
    const back: Record<string, Patch> = {};
    const reverse = diffCard(merged, keep);
    if (Object.keys(reverse).length) back[keep.id] = reverse;
    for (const group of groups) if (update[group.id]) back[group.id] = { members: group.members ?? {} };
    await patchCards(account, back, label)?.done;
  };
  return { handle, undo: () => undoOr(handle, restore) };
}

/** Send many new cards, a few hundred kilobytes per request. */
export async function createMany(account: string, drafts: readonly CardDraft[], label: string, onProgress?: (done: number) => void): Promise<number> {
  const engine = getEngine();
  let created = 0;
  let batch: Record<string, CardDraft> = {};
  let size = 0;
  const flush = async () => {
    const count = Object.keys(batch).length;
    if (!count) return;
    const outcome = await engine.change({ ...cardWhere(account), create: batch, label }).done;
    created += Object.keys(outcome.created).length;
    onProgress?.(created);
    batch = {};
    size = 0;
  };
  for (const [index, draft] of drafts.entries()) {
    const body = asDraft(draft);
    const bytes = JSON.stringify(body).length;
    if (size + bytes > 1_500_000 || Object.keys(batch).length >= 100) await flush();
    batch[creationId(`i${index}x`)] = body;
    size += bytes;
  }
  await flush();
  return created;
}
