// Changing and deleting events, including one occurrence of a repeat ("this"),
// it and the ones after ("following", which splits the series in two) or the
// whole series ("all").
import { addLocalMinutes, compareLocal, localMinutesBetween, parseLocal } from './time';
import { eventZone, rulesOf, rulesProps, ruleStarts, without } from './recur';
import type { CalendarEvent, EventPatch, LocalDateTime, RecurrenceRule } from './types';

export type Scope = 'this' | 'following' | 'all';

/** What to send: an update, a new event, and/or a removal (in that order). */
export interface EditPlan {
  readonly update?: { readonly id: string; readonly patch: EventPatch };
  readonly create?: Readonly<Record<string, unknown>>;
  readonly destroy?: string;
}

/** Properties the server sets; never copied into a new event. */
const SERVER_SET = ['id', 'uid', 'created', 'updated', 'sequence', 'isOrigin', 'utcStart', 'utcEnd', 'blobId', 'baseEventId', 'recurrenceId', 'recurrenceIdTimeZone'];

export function newUid(): string {
  // randomUUID needs a secure context; getRandomValues works everywhere.
  if (typeof crypto.randomUUID === 'function') return `${crypto.randomUUID()}@aird`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}@aird`;
}

/** A copy of an event to create elsewhere (duplicate, copy to another calendar, split). */
export function copyOf(event: CalendarEvent, uid = newUid()): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...event, uid };
  for (const key of SERVER_SET) if (key !== 'uid') delete copy[key];
  return copy;
}

function overridesPatch(base: CalendarEvent, recurrenceId: LocalDateTime, value: EventPatch | null): EventPatch {
  const key = Object.keys(base.recurrenceOverrides ?? {}).find((id) => id.slice(0, 19) === recurrenceId) ?? recurrenceId;
  if (base.recurrenceOverrides && Object.keys(base.recurrenceOverrides).length) return { [`recurrenceOverrides/${key}`]: value };
  return value === null ? {} : { recurrenceOverrides: { [key]: value } };
}

/** Wall-clock minutes the start moved by (0 when it didn't). */
function startShift(from: LocalDateTime | undefined, changes: Readonly<Record<string, unknown>>): number {
  const to = changes.start;
  if (typeof to !== 'string' || !from) return 0;
  return localMinutesBetween(from, to);
}

function shiftOverrides(overrides: CalendarEvent['recurrenceOverrides'], minutes: number, keep: (id: string) => boolean): Record<string, EventPatch> {
  const out: Record<string, EventPatch> = {};
  for (const [id, patch] of Object.entries(overrides ?? {})) {
    if (!keep(id)) continue;
    const moved = addLocalMinutes(id.slice(0, 19), minutes);
    const next: Record<string, unknown> = { ...patch };
    if (typeof patch.start === 'string') next.start = addLocalMinutes(patch.start, minutes);
    out[moved] = next;
  }
  return out;
}

/** The second before a recurrence id, as UNTIL for the part of a series before it. */
function justBefore(recurrenceId: LocalDateTime): LocalDateTime {
  const parts = parseLocal(recurrenceId);
  if (!parts) return recurrenceId;
  const wall = Date.UTC(parts.date.year, parts.date.month - 1, parts.date.day, parts.time.hour, parts.time.minute, parts.second) - 1000;
  return new Date(wall).toISOString().slice(0, 19);
}

/** How many occurrences a rule gives before `recurrenceId`. */
function countBefore(base: CalendarEvent, rule: RecurrenceRule, recurrenceId: LocalDateTime): number {
  const start = parseLocal(base.start);
  const stop = parseLocal(recurrenceId);
  if (!start || !stop) return 0;
  const wall = Date.UTC(stop.date.year, stop.date.month - 1, stop.date.day, stop.time.hour, stop.time.minute, stop.second) - 1000;
  return ruleStarts(rule, start, Number.NEGATIVE_INFINITY, wall, { limit: 100_000, zone: eventZone(base, 'UTC') }).length;
}

function rulesBefore(base: CalendarEvent, recurrenceId: LocalDateTime): RecurrenceRule[] {
  return rulesOf(base).map((rule) => ({ ...without(rule, ['count']), until: justBefore(recurrenceId) }));
}

function rulesFrom(base: CalendarEvent, recurrenceId: LocalDateTime, minutes: number): RecurrenceRule[] {
  return rulesOf(base).map((rule) => {
    if (rule.count) return { ...rule, count: Math.max(1, rule.count - countBefore(base, rule, recurrenceId)) };
    if (rule.until) return { ...rule, until: addLocalMinutes(rule.until, minutes) };
    return rule;
  });
}

/** Changes to a whole series: a moved start moves every changed occurrence and UNTIL with it. */
function planWhole(base: CalendarEvent, minutes: number, changes: Readonly<Record<string, unknown>>): EditPlan {
  const patch: Record<string, unknown> = { ...changes };
  if (!minutes || !base.start) {
    delete patch.start;
    return { update: { id: base.id, patch } };
  }
  patch.start = addLocalMinutes(base.start, minutes);
  if (base.recurrenceOverrides) patch.recurrenceOverrides = shiftOverrides(base.recurrenceOverrides, minutes, () => true);
  const rules = rulesOf(base);
  if (rules.some((rule) => rule.until)) {
    Object.assign(patch, rulesProps(rules.map((rule) => (rule.until ? { ...rule, until: addLocalMinutes(rule.until, minutes) } : rule)), base));
  }
  return { update: { id: base.id, patch } };
}

/** This and following: end the series before this occurrence, start a new one here. */
function planFollowing(base: CalendarEvent, recurrenceId: LocalDateTime, minutes: number, changes: Readonly<Record<string, unknown>>): EditPlan {
  const earlier = Object.fromEntries(Object.entries(base.recurrenceOverrides ?? {}).filter(([id]) => compareLocal(id, recurrenceId) < 0));
  const update: EventPatch = { ...rulesProps(rulesBefore(base, recurrenceId), base), recurrenceOverrides: Object.keys(earlier).length ? earlier : null };
  const later = shiftOverrides(base.recurrenceOverrides, minutes, (id) => compareLocal(id, recurrenceId) >= 0);
  const create: Record<string, unknown> = {
    ...copyOf(base),
    ...changes,
    start: addLocalMinutes(recurrenceId, minutes),
    ...rulesProps(rulesFrom(base, recurrenceId, minutes), base),
    recurrenceOverrides: Object.keys(later).length ? later : null,
  };
  return { update: { id: base.id, patch: update }, create };
}

/** The plan for changing an event (or one of its occurrences) to show `changes`. */
export function planEdit(base: CalendarEvent, recurrenceId: LocalDateTime | null, scope: Scope, changes: Readonly<Record<string, unknown>>): EditPlan {
  const repeating = Boolean(rulesOf(base).length || base.recurrenceOverrides);
  if (!repeating || recurrenceId === null) return { update: { id: base.id, patch: changes } };
  if (scope === 'this') {
    const current = Object.entries(base.recurrenceOverrides ?? {}).find(([id]) => id.slice(0, 19) === recurrenceId)?.[1] ?? {};
    return { update: { id: base.id, patch: overridesPatch(base, recurrenceId, { ...current, ...changes }) } };
  }
  const occurrenceStart = (base.recurrenceOverrides?.[recurrenceId]?.start as string | undefined) ?? recurrenceId;
  const minutes = startShift(occurrenceStart, changes);
  const isFirst = base.start !== undefined && compareLocal(recurrenceId, base.start) <= 0;
  if (scope === 'all' || isFirst) return planWhole(base, minutes, changes);
  return planFollowing(base, recurrenceId, minutes, changes);
}

/** The plan for deleting an event, one occurrence, or it and the ones after. */
export function planDelete(base: CalendarEvent, recurrenceId: LocalDateTime | null, scope: Scope): EditPlan {
  const repeating = Boolean(rulesOf(base).length || base.recurrenceOverrides);
  if (!repeating || recurrenceId === null || scope === 'all') return { destroy: base.id };
  if (scope === 'this') return { update: { id: base.id, patch: overridesPatch(base, recurrenceId, { excluded: true }) } };
  if (base.start && compareLocal(recurrenceId, base.start) <= 0) return { destroy: base.id };
  const earlier = Object.fromEntries(Object.entries(base.recurrenceOverrides ?? {}).filter(([id]) => compareLocal(id, recurrenceId) < 0));
  return { update: { id: base.id, patch: { ...rulesProps(rulesBefore(base, recurrenceId), base), recurrenceOverrides: Object.keys(earlier).length ? earlier : null } } };
}

/** The patch that moves an occurrence by `minutes` (and resizes it by `grow` minutes). */
export function moveChanges(event: CalendarEvent, minutes: number, grow = 0, durationFor?: (minutes: number) => string): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  if (minutes && event.start) changes.start = addLocalMinutes(event.start, minutes);
  if (grow && durationFor) changes.duration = durationFor(grow);
  return changes;
}
