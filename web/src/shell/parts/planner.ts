// Planner REST calls (docs/planner-api.md §5, §6, §9), over the engine's HTTP client. Sections import it as '@shell/parts/planner'.
import { getEngine } from '@engine';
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

/** A new private calendar feed link; the old one stops working. */
export function resetFeed(): Promise<{ url: string; webcalUrl?: string }> {
  return getEngine().http.post<{ url: string; webcalUrl?: string }>('/api/next/calendar/feed/reset', {});
}

/** Ask the people who haven't voted (organizer, at most once an hour). */
export function remindPoll(pollId: string): Promise<unknown> {
  return getEngine().http.post(`/api/next/polls/${encodeURIComponent(pollId)}/remind`, {});
}

/** A time poll's chosen slot becomes an event inviting the voters who picked it. */
export function pollEvent(pollId: string, optionId: string, title: string): Promise<{ eventId: string }> {
  return getEngine().http.post<{ eventId: string }>(`/api/next/polls/${encodeURIComponent(pollId)}/event`, { optionId, title });
}
