// The picker learns what you use: items you reference often and lately come
// first. Kept per person in this browser, in the device setting 'refs.recent'
// (only kinds and ids, never titles), at most MAX_ITEMS per person.
//
//   noteUse(option);                     // after a pick
//   const sorted = rankOptions(options); // most used first, the rest in their order
import type { RefOption, RefToken } from '@contracts/refs';
import { readStored, writeStored } from '@lib/storage';
import { refsUser } from './config';

/** lib/storage key of the device setting 'refs.recent' (the shell stores device settings as 'setting.<key>'). */
export const RECENT_KEY = 'setting.refs.recent';
const MAX_ITEMS = 200;
/** A use counts half as much after this long. */
const HALF_LIFE_MS = 14 * 24 * 3600 * 1000;

interface Use {
  /** 'list:<id>' (an option's id) or 'list~<name>' (a token's name). */
  readonly k: string;
  /** Uses, decayed to `at`. */
  readonly n: number;
  readonly at: number;
}

type Stored = Readonly<Record<string, readonly Use[]>>;

function read(): Stored {
  const value = readStored<unknown>(RECENT_KEY);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Stored) : {};
}

function who(): string {
  return refsUser() ?? '';
}

function decayed(use: Use, now: number): number {
  return use.n * 0.5 ** (Math.max(0, now - use.at) / HALF_LIFE_MS);
}

function optionKey(option: Pick<RefOption, 'kind' | 'id'>): string {
  return `${option.kind}:${option.id}`;
}

function nameKey(token: RefToken): string {
  return `${token.kind}~${token.name}`;
}

/** Remember a pick (by the option's id and, when known, its short name). */
export function noteUse(option: Pick<RefOption, 'kind' | 'id'>, name?: string, now: number = Date.now()): void {
  const keys = [optionKey(option)];
  if (name) keys.push(nameKey({ kind: option.kind, name }));
  const all = read();
  const mine = [...(all[who()] ?? [])];
  for (const key of keys) {
    const at = mine.findIndex((use) => use.k === key);
    const before = at >= 0 ? decayed(mine[at] as Use, now) : 0;
    if (at >= 0) mine.splice(at, 1);
    mine.unshift({ k: key, n: before + 1, at: now });
  }
  mine.sort((a, b) => decayed(b, now) - decayed(a, now));
  writeStored(RECENT_KEY, { ...all, [who()]: mine.slice(0, MAX_ITEMS) });
}

/** How much this person uses an item (0: never). */
export function useScore(option: Pick<RefOption, 'kind' | 'id' | 'name'>, now: number = Date.now()): number {
  const mine = read()[who()] ?? [];
  const keys = new Set([optionKey(option)]);
  if (option.name) keys.add(nameKey({ kind: option.kind, name: option.name }));
  let best = 0;
  for (const use of mine) if (keys.has(use.k)) best = Math.max(best, decayed(use, now));
  return best;
}

/** The options with the most used first; options never used keep their order, after them. */
export function rankOptions<T extends Pick<RefOption, 'kind' | 'id' | 'name'>>(options: readonly T[], now: number = Date.now()): T[] {
  return options
    .map((option, at) => ({ option, at, score: useScore(option, now) }))
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .map((entry) => entry.option);
}

/** Forget this person's history (a "clear" button, tests). */
export function forgetUses(): void {
  const all = { ...read() };
  delete (all as Record<string, unknown>)[who()];
  writeStored(RECENT_KEY, all);
}
