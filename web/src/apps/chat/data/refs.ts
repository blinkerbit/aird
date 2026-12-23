// The lists, polls and meetings linked to each conversation, the emails,
// events and files pinned to it, and the state of its list line cards (the
// Planner), one copy for the page: the shelf above the
// composer loads it, and the cards in the conversation read who can open their
// item from it (no request per card). Access changes show here at once and are
// put back if the server refuses.
import { signal } from '@preact/signals';
import { chatApi } from './api';
import type { ChatLineState, ChatPin, ChatRef, RefAccessChange, RefAccessState } from './types';

const NONE: readonly ChatRef[] = [];
const NO_PINS: readonly ChatPin[] = [];

/** Conversation id → its linked items, once loaded. */
export const chatRefs = signal<ReadonlyMap<string, readonly ChatRef[]>>(new Map());

/** Conversation id → its pinned emails, events and files, once loaded. */
export const chatPins = signal<ReadonlyMap<string, readonly ChatPin[]>>(new Map());

/** Conversation id → its list line cards now, by line id (the Planner), once loaded. */
export const chatLines = signal<ReadonlyMap<string, ReadonlyMap<string, ChatLineState>>>(new Map());

/** A line card's state now, when the conversation's refs are loaded and have it. */
export function findLine(convId: string, id: string): ChatLineState | undefined {
  return chatLines.value.get(convId)?.get(id);
}

export function setLines(convId: string, lines: readonly ChatLineState[]): void {
  chatLines.value = new Map(chatLines.value).set(convId, new Map(lines.map((line) => [line.id, line])));
}

export function pinsOf(convId: string): readonly ChatPin[] {
  return chatPins.value.get(convId) ?? NO_PINS;
}

export function setPins(convId: string, pins: readonly ChatPin[]): void {
  chatPins.value = new Map(chatPins.value).set(convId, pins);
}

/** Add or replace one pin, when the conversation's pins are loaded. */
export function upsertPin(convId: string, pin: ChatPin): void {
  const pins = chatPins.value.get(convId) ?? NO_PINS;
  const at = pins.findIndex((entry) => entry.kind === pin.kind && entry.id === pin.id);
  setPins(convId, at < 0 ? [pin, ...pins] : pins.map((entry, index) => (index === at ? pin : entry)));
}

export function dropPin(convId: string, kind: string, id: string): void {
  const pins = chatPins.value.get(convId);
  if (pins) setPins(convId, pins.filter((pin) => !(pin.kind === kind && pin.id === id)));
}

/** The latest load per conversation: an older answer arriving late is dropped. */
const loads = new Map<string, number>();
let loadSeq = 0;

const same = (ref: ChatRef, kind: string, id: string) => ref.kind === kind && ref.id === id;

export function refsOf(convId: string): readonly ChatRef[] {
  return chatRefs.value.get(convId) ?? NONE;
}

/** The linked item, if the conversation's refs are loaded and have it. */
export function findRef(convId: string, kind: string, id: string): ChatRef | undefined {
  return chatRefs.value.get(convId)?.find((ref) => same(ref, kind, id));
}

export function setRefs(convId: string, refs: readonly ChatRef[]): void {
  chatRefs.value = new Map(chatRefs.value).set(convId, refs);
}

/** Load (or reload) a conversation's refs. Failures keep what was there. */
export async function loadRefs(convId: string): Promise<void> {
  loadSeq += 1;
  const mine = loadSeq;
  loads.set(convId, mine);
  const data = await chatApi.refs(convId);
  if (loads.get(convId) !== mine) return;
  setRefs(convId, data.refs);
  setPins(convId, data.pins ?? NO_PINS);
  setLines(convId, data.lines ?? []);
}

/** Conversations whose refs a card asked for and that haven't come yet (one request each). */
const asked = new Set<string>();

/** Load a conversation's refs once, for a card shown where the shelf isn't (it reloads them as they change). */
export function ensureRefs(convId: string): void {
  if (!convId || asked.has(convId) || chatRefs.peek().has(convId)) return;
  asked.add(convId);
  loadRefs(convId)
    .catch(() => undefined)
    .finally(() => asked.delete(convId));
}

/** Add or replace one ref (a list just linked), when the conversation's refs are loaded. */
export function upsertRef(convId: string, ref: ChatRef): void {
  const refs = chatRefs.value.get(convId);
  if (!refs) return;
  const at = refs.findIndex((entry) => same(entry, ref.kind, ref.id));
  setRefs(convId, at < 0 ? [...refs, ref] : refs.map((entry, index) => (index === at ? { ...entry, ...ref } : entry)));
}

export function dropRef(convId: string, kind: string, id: string): void {
  const refs = chatRefs.value.get(convId);
  if (refs) setRefs(convId, refs.filter((ref) => !same(ref, kind, id)));
}

function patchRef(convId: string, kind: string, id: string, patch: Partial<ChatRef>): void {
  const refs = chatRefs.value.get(convId);
  if (!refs?.some((ref) => same(ref, kind, id))) return;
  setRefs(convId, refs.map((ref) => (same(ref, kind, id) ? { ...ref, ...patch } : ref)));
}

/** What a change is expected to make of the ref, shown before the server answers. */
function expected(ref: ChatRef | undefined, change: RefAccessChange): Partial<ChatRef> {
  const follow = change.follow ?? (change.chatOnly ? false : ref?.follow === true);
  if (change.chatOnly || change.follow !== undefined) return { access: follow ? 'chat-live' : 'chat', follow };
  return {};
}

/**
 * Change who can open a linked list or poll: `follow` (the group carries the
 * access) or `chatOnly` (a public item becomes private to this chat). Shown at
 * once; put back and rethrown if the server refuses.
 */
export async function changeAccess(convId: string, kind: string, id: string, change: RefAccessChange): Promise<RefAccessState> {
  const before = findRef(convId, kind, id);
  patchRef(convId, kind, id, expected(before, change));
  try {
    const state = await chatApi.setRefAccess(convId, kind, id, change);
    patchRef(convId, kind, id, { access: state.access, follow: state.follow, group: state.group, canChange: state.canChange });
    return state;
  } catch (error) {
    const refs = chatRefs.value.get(convId);
    if (before && refs) setRefs(convId, refs.map((ref) => (same(ref, kind, id) ? before : ref)));
    throw error;
  }
}
