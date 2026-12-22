// What every part of the calendar screen shares: the zone, today, my
// addresses, the calendars, and the screen's verbs (open, edit, create, move).
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import type { Anchor } from '@kit/popover';
import type { Breakpoint } from '@kit/layout';
import type { MenuEntry } from '@kit/menu';
import type { PlainDate } from '@lib/time';
import type { Occurrence } from './model/occurrences';
import { hasGuests, iOrganize } from './model/people';
import type { Todo } from './model/todos';
import type { TodoCtx } from './todos';
import type { Calendar } from './model/types';
import type { View } from './range';

export interface CalendarInfo {
  /** `${account}/${id}`. */
  readonly key: string;
  readonly account: string;
  readonly accountName: string;
  /** In someone else's account (shared with me). */
  readonly shared: boolean;
  readonly calendar: Calendar;
  readonly name: string;
  readonly tone: TagColor;
  readonly visible: boolean;
  readonly writeAll: boolean;
  readonly writeOwn: boolean;
  readonly mayRsvp: boolean;
}

/** A stretch of time picked in a view, for a new event. */
export interface Slot {
  readonly start: number;
  readonly end: number;
  readonly allDay: boolean;
}

export interface CalendarCtx {
  readonly zone: string;
  readonly secondZone: string | null;
  readonly locale: string;
  readonly now: number;
  readonly today: PlainDate;
  readonly weekStart: number;
  readonly workDays: readonly number[];
  readonly weekNumbers: boolean;
  readonly size: Breakpoint;
  /** My calendar addresses, lower-cased. */
  readonly mine: ReadonlySet<string>;
  readonly calendars: ReadonlyMap<string, CalendarInfo>;
  /** The account whose contacts people are picked from. */
  readonly contactsAccount: string | null;
  /** Where new events go by default. */
  readonly defaultCalendar: CalendarInfo | null;
  /** Every occurrence loaded for the view (and around it). */
  readonly occurrences: readonly Occurrence[];
  readonly view: View;
  readonly anchor: PlainDate;
  goto(date: PlainDate, view?: View): void;
  open(occurrence: Occurrence, anchor: Anchor | null): void;
  edit(occurrence: Occurrence): void;
  create(slot: Slot, anchor: Anchor | null, full?: boolean): void;
  move(occurrence: Occurrence, minutes: number, grow: number): Promise<void>;
  menuFor(occurrence: Occurrence): MenuEntry[];
  slotMenu(slot: Slot): MenuEntry[];
  /** The Planner's to-dos for the days on screen; null with the Planner or "Show to-dos" off. */
  readonly todos?: TodoCtx | null;
  /** A to-do's menu: open it, block time for it, move it. */
  todoMenu?(todo: Todo): MenuEntry[];
}

export const CalendarContext = createContext<CalendarCtx | null>(null);

export function useCal(): CalendarCtx {
  const value = useContext(CalendarContext);
  if (!value) throw new Error('Calendar parts must render inside the calendar screen');
  return value;
}

/** Whether I may change this occurrence: Aird copies never; otherwise the calendar's rights decide. */
export function canEdit(occurrence: Occurrence, info: CalendarInfo | undefined, mine: ReadonlySet<string>): boolean {
  if (occurrence.copy || !info) return false;
  if (info.writeAll) return true;
  return info.writeOwn && (!hasGuests(occurrence.base) || iOrganize(occurrence.base, mine));
}

/** Whether I can move it in time: only events I organise (attendees can only move their own copy, asked first). */
export function canMove(occurrence: Occurrence, info: CalendarInfo | undefined, mine: ReadonlySet<string>): boolean {
  return canEdit(occurrence, info, mine) && occurrence.status !== 'cancelled';
}
