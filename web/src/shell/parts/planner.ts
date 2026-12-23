// Planner REST calls (docs/planner-api.md §5, §6, §9), over the engine's HTTP client. Sections import it as '@shell/parts/planner'.
import { getEngine } from '@engine';
import { localTimeZone } from '@lib/time';
import type { PlannerSettings, SavedFilter, TaskChange, TaskItem, TaskPage, TaskQuery } from '@lib/planner/types';

const BASE = '/api/next/planner';

function query(input: TaskQuery): Record<string, string> {
  const out: Record<string, string> = {};
  if (input.scope) out['scope'] = input.scope;
  if (input.from) out['from'] = input.from;
  if (input.to) out['to'] = input.to;
  if (input.zone) out['zone'] = input.zone;
  if (input.includeDone) out['includeDone'] = '1';
  if (input.cursor) out['cursor'] = input.cursor;
  if (input.limit) out['limit'] = String(input.limit);
  return out;
}

/** One page of My tasks (or the calendar's to-dos with scope 'calendar'). */
export function fetchTasks(input: TaskQuery = {}, signal?: AbortSignal): Promise<TaskPage> {
  return getEngine().http.get<TaskPage>(`${BASE}/tasks`, { query: query(input), ...(signal ? { signal } : {}) });
}

/** Tick, re-date, take, drop or finish one task; the answer is the line as it is now. */
export function changeTask(itemId: string, change: TaskChange): Promise<TaskItem> {
  return getEngine().http.post<TaskItem>(`${BASE}/tasks/${encodeURIComponent(itemId)}`, change);
}

export async function getFilters(): Promise<SavedFilter[]> {
  const reply = await getEngine().http.get<{ filters?: SavedFilter[] }>(`${BASE}/filters`);
  return Array.isArray(reply.filters) ? reply.filters : [];
}

export function putFilters(filters: readonly SavedFilter[]): Promise<unknown> {
  return getEngine().http.put(`${BASE}/filters`, { filters });
}

export function getSettings(): Promise<PlannerSettings> {
  return getEngine().http.get<PlannerSettings>(`${BASE}/settings`);
}

export function putSettings(settings: PlannerSettings): Promise<PlannerSettings> {
  return getEngine().http.put<PlannerSettings>(`${BASE}/settings`, settings);
}

let zoneAsked: Promise<void> | null = null;

/**
 * Once a page load: if the person never saved a zone in their Planner settings, save this
 * device's, so a repeat rolls and a day-only date falls on their own calendar, not UTC's
 * (docs/planner-api.md §8). Profile → Notifications shows it and can change it.
 */
export function rememberZone(): Promise<void> {
  // A refusal (a zone name this server lacks) or a failure is left until the next page load,
  // so a tick never waits on it twice.
  zoneAsked ??= (async () => {
    const settings = await getSettings();
    if (settings.zone) return;
    await putSettings({ ...settings, zone: localTimeZone() });
  })().catch(() => undefined);
  return zoneAsked;
}

/** Tests: ask again on the next rememberZone(). */
export function forgetZoneAsked(): void {
  zoneAsked = null;
}

/** A new private calendar feed link; the old one stops working. */
export function resetFeed(): Promise<{ url: string; webcalUrl?: string }> {
  return getEngine().http.post<{ url: string; webcalUrl?: string }>('/api/next/calendar/feed/reset', {});
}

/** Ask the people who haven't voted (organizer, at most once an hour). */
export function remindPoll(pollId: string): Promise<unknown> {
  return getEngine().http.post(`/api/next/polls/${encodeURIComponent(pollId)}/remind`, {});
}

/** A time poll's chosen slot becomes an event inviting the voters who picked it. */
/** The poll's one event (docs/planner-api.md §9): `again` when it already had one, then `optionId` is that event's slot. */
export interface PollEventReply {
  readonly eventId: string;
  readonly optionId: string;
  readonly again: boolean;
}

/** Make the event for a time poll: *optionId* the organizer's pick, or null for the winner. */
export function pollEvent(pollId: string, optionId: string | null, title: string): Promise<PollEventReply> {
  return getEngine().http.post<PollEventReply>(`/api/next/polls/${encodeURIComponent(pollId)}/event`, optionId ? { optionId, title } : { title });
}
