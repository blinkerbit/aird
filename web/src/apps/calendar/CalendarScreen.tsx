// The calendar screen: the side column, the toolbar and one view (day, 3
// days, work week, week, month, year, agenda or tasks), with the event card,
// quick create, the editor and the calendar dialogs over it. The address
// keeps the view and date (/calendar?view=week&date=2026-12-10), and
// /calendar?account=…&event=… opens an event (calendar notifications link there).
// With the Planner on (flag 'planner'), tasks with a due day show as to-dos
// (todos.ts) instead of their Stalwart copies.
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import type { TagColor } from '@contracts/wire.generated';
import { CAPABILITIES } from '@engine';
import type { DataRecord } from '@engine';
import { IconButton } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { swipeTracker } from '@kit/gestures';
import type { SwipeSide } from '@kit/gestures';
import { useBreakpoint } from '@kit/layout';
import type { MenuEntry } from '@kit/menu';
import type { Anchor } from '@kit/popover';
import { ErrorState } from '@kit/states';
import { toast } from '@kit/toast';
import { colorFor } from '@kit/tokens';
import { addDays, formatLocale, sameDate, timeFromMinutes, toInstant, zonedParts } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { navigate, setSetting, t, useMe, useSetting } from '@shell';
import { AgendaView } from './AgendaView';
import { Aside } from './Aside';
import { ChoiceHost } from './ask';
import { screen } from './bridge';
import type { ScreenVerbs } from './bridge';
import { CalendarDialog } from './CalendarDialog';
import { canEdit, CalendarContext } from './context';
import type { CalendarCtx, CalendarInfo, Slot } from './context';
import { calendarAccounts, sortCalendars, useCalendarSettings, useEvents, useJmapSession, useMyAddresses, useWholeLists } from './data';
import type { AccountEvents, CalendarAccount } from './data';
import { draftOf, newDraft } from './draft';
import type { Draft } from './draft';
import { Editor } from './Editor';
import type { EditorRequest } from './Editor';
import { EventCard } from './EventCard';
import { BIRTHDAYS, birthdayEvents, useCards } from './extras';
import { registerCalendarIcons } from './icons';
import { ImportDialog } from './ImportDialog';
import { calendarTone } from './model/colors';
import { airdCopy } from './model/links';
import { buildOccurrences, isoKey } from './model/occurrences';
import type { EventSet, Occurrence } from './model/occurrences';
import { iOrganize } from './model/people';
import { eventSpan, isRecurring, nextInstance } from './model/recur';
import { DAY_MS, dayStart, HOUR_MS, MINUTE_MS } from './model/time';
import { copyTitles, quickDays } from './model/todos';
import type { Todo } from './model/todos';
import type { Calendar, CalendarEvent } from './model/types';
import { MonthView } from './MonthView';
import { useNotices } from './notices';
import type { Notice } from './notices';
import { answer, copyLink, download, move, remove } from './ops';
import { defaultDuration, defaultView, useDisplayZone, useHidden, useMyColors, useSecondZone, useWeekStart, useWorkDays } from './prefs';
import { PrintSheet } from './Print';
import type { PrintRequest } from './Print';
import { QuickCreate } from './QuickCreate';
import { AGENDA_DAYS, GRID_VIEWS, LIST_VIEWS, placeUrl, rangeTitle, readPlace, step, viewDays } from './range';
import type { Place, View } from './range';
import { SettingsDialog } from './SettingsDialog';
import { SubscribeDialog } from './SubscribeDialog';
import { TimeGrid } from './TimeGrid';
import { mayChange } from './Todo';
import { openTask, taskLink, TODOS_SETTING, useTodos } from './todos';
import type { TodoCtx } from './todos';
import { Toolbar } from './Toolbar';
import { YearView } from './YearView';

type DialogState =
  | { readonly kind: 'calendar'; readonly info: CalendarInfo | null; readonly account: string }
  | { readonly kind: 'settings' }
  | { readonly kind: 'import' }
  | { readonly kind: 'subscribe' }
  | null;

interface CardState {
  readonly occurrence: Occurrence;
  readonly anchor: Anchor | null;
}

interface QuickState {
  readonly slot: Slot;
  readonly anchor: Anchor | null;
}

/** A new event asked for before the calendars arrived. */
interface PendingCreate {
  readonly slot: Slot;
  readonly at: Anchor | null;
  readonly full: boolean;
  /** What the new event starts with (a to-do's "Block time": its title and link). */
  readonly prefill?: Prefill;
}

type Prefill = Partial<Pick<Draft, 'title' | 'description'>>;

type Tone = (account: string, calendarId: string) => TagColor;

/** How events become occurrences on this screen. */
interface Expansion {
  readonly zone: string;
  readonly hidden: ReadonlySet<string>;
  readonly tone: Tone;
  readonly mine: ReadonlySet<string>;
  readonly showDeclined: boolean;
}

/** The current time, ticking each minute (on the minute). */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer = 0;
    const tick = () => {
      setNow(Date.now());
      timer = globalThis.setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS) + 50);
    };
    timer = globalThis.setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS) + 50);
    const wake = () => {
      if (document.visibilityState === 'visible') setNow(Date.now());
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      globalThis.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, []);
  return now;
}

/** The same array as last render while its items are the same objects. */
function useStable<T>(list: readonly T[]): readonly T[] {
  const kept = useRef(list);
  const before = kept.current;
  if (before.length !== list.length || before.some((item, index) => item !== list[index])) kept.current = list;
  return kept.current;
}

const EXTRA_TONES: Readonly<Record<string, TagColor>> = { [BIRTHDAYS]: 'pink' };
const isExtra = (account: string) => account === BIRTHDAYS;
const writable = (info: CalendarInfo | null | undefined): info is CalendarInfo => Boolean(info && (info.writeAll || info.writeOwn));

// ---- calendars and events ------------------------------------------------------

function calendarInfo(account: CalendarAccount, calendar: Calendar & DataRecord, shared: boolean, myColors: Readonly<Record<string, TagColor>>, hidden: ReadonlySet<string>): CalendarInfo {
  const key = `${account.id}/${calendar.id}`;
  const rights = calendar.myRights;
  const writeAll = !account.readOnly && (rights?.mayWriteAll ?? !shared);
  return {
    key,
    account: account.id,
    accountName: account.name,
    shared,
    calendar,
    name: calendar.name || t('calendar.unnamed'),
    tone: calendarTone(key, calendar.color, myColors),
    visible: !hidden.has(key) && calendar.isVisible !== false,
    writeAll,
    writeOwn: !account.readOnly && (rights?.mayWriteOwn ?? writeAll),
    mayRsvp: rights?.mayRSVP ?? !shared,
  };
}

/** Every calendar the screen shows: my own, then shared ones I'm subscribed to. */
export function calendarInfos(
  accounts: readonly CalendarAccount[],
  lists: ReadonlyMap<string, { readonly list: readonly (Calendar & DataRecord)[] }>,
  primary: string | null,
  myColors: Readonly<Record<string, TagColor>>,
  hidden: ReadonlySet<string>,
): CalendarInfo[] {
  const out: CalendarInfo[] = [];
  for (const account of accounts) {
    const shared = account.id !== primary;
    for (const calendar of sortCalendars(lists.get(account.id)?.list ?? [])) {
      if (!shared || calendar.isSubscribed !== false) out.push(calendarInfo(account, calendar, shared, myColors, hidden));
    }
  }
  return out;
}

/** Where new events go: my default calendar, else my first writable one. */
export function pickDefault(infos: readonly CalendarInfo[]): CalendarInfo | null {
  const own = infos.filter((info) => !info.shared && writable(info));
  return own.find((info) => info.calendar.isDefault) ?? own[0] ?? infos.find((info) => info.writeAll) ?? null;
}

/** Not a Stalwart copy of a list item (with the Planner on, those show as to-dos instead). */
const notListCopy = (event: CalendarEvent) => airdCopy(event)?.kind !== 'list';

/**
 * Each account's events, the changes still on their way, and the extra
 * calendars. `todosInstead`: the Planner is on, so copies of list items are
 * left out (their tasks show as to-dos, and nothing shows twice).
 */
function eventSets(accountEvents: readonly AccountEvents[], birthdays: readonly CalendarEvent[], todosInstead = false): EventSet[] {
  const keep = (events: readonly CalendarEvent[]) => (todosInstead ? events.filter(notListCopy) : events);
  const out: EventSet[] = accountEvents.map((item) => ({ account: item.account, events: keep(item.events) }));
  for (const item of accountEvents) {
    const known = new Set(item.events.map((event) => event.id));
    const pending = keep(item.pending.filter((event) => !known.has(event.id)));
    if (pending.length) out.push({ account: item.account, events: pending, pending: true });
  }
  if (birthdays.length) out.push({ account: BIRTHDAYS, events: birthdays });
  return out;
}

/** The days ('YYYY-MM-DD') occurrences touch. */
function occupiedDays(list: readonly Occurrence[], zone: string): Set<string> {
  const found = new Set<string>();
  for (const occurrence of list) {
    let day = zonedParts(occurrence.start, zone).date;
    const lastDay = zonedParts(Math.max(occurrence.start, occurrence.end - 1), zone).date;
    for (let guard = 0; guard < 62; guard += 1) {
      found.add(isoKey(day));
      if (sameDate(day, lastDay)) break;
      day = addDays(day, 1);
    }
  }
  return found;
}

/** Invitations waiting for my answer: the next time of each, up to a year ahead. */
function pendingInvitations(set: AccountEvents | undefined, now: number, expansion: Expansion): Occurrence[] {
  if (!set) return [];
  const waiting = set.events.filter((event) => !iOrganize(event, expansion.mine));
  const list = buildOccurrences([{ account: set.account, events: waiting }], { ...expansion, from: now - HOUR_MS, to: now + 365 * DAY_MS, showDeclined: false });
  const seen = new Set<string>();
  return list.filter((occurrence) => {
    if (occurrence.myStatus !== 'needs-action' || occurrence.status === 'cancelled' || occurrence.copy || seen.has(occurrence.eventId)) return false;
    seen.add(occurrence.eventId);
    return true;
  });
}

/** Whether an occurrence's event has gone from its account (once that account has loaded). */
function eventGone(occurrence: Occurrence, sets: readonly AccountEvents[]): boolean {
  if (isExtra(occurrence.account)) return false;
  const set = sets.find((item) => item.account === occurrence.account);
  if (set?.status !== 'ready') return false;
  const id = occurrence.eventId;
  return !set.events.some((event) => event.id === id) && !set.pending.some((event) => event.id === id);
}

/** The occurrence as it is now (after a change), wherever it shows. */
function liveOccurrence(occurrence: Occurrence, ...lists: readonly (readonly Occurrence[])[]): Occurrence {
  for (const list of lists) {
    const found = list.find((item) => item.key === occurrence.key);
    if (found) return found;
  }
  return occurrence;
}

/** What a view lists: the tasks view only Aird list items. */
function visibleFor(view: View, occurrences: readonly Occurrence[]): readonly Occurrence[] {
  return view === 'tasks' ? occurrences.filter((occurrence) => occurrence.copy?.kind === 'list') : occurrences;
}

function loadState(accountEvents: readonly AccountEvents[]): { loading: boolean; failed: boolean } {
  const empty = (item: AccountEvents) => !item.events.length;
  return {
    loading: accountEvents.some((item) => item.status === 'loading' && empty(item)),
    failed: accountEvents.length > 0 && accountEvents.every((item) => item.status === 'error' && empty(item)),
  };
}

/** The occurrence a link names: by recurrence id, else the next one (or the event itself). */
export function occurrenceOf(
  account: string,
  event: CalendarEvent,
  recurrenceId: string | null,
  now: number,
  zone: string,
  tone: Tone,
  mine: ReadonlySet<string>,
): Occurrence | null {
  let around: number;
  if (recurrenceId) around = Date.parse(`${recurrenceId}Z`);
  else if (isRecurring(event)) around = nextInstance(event, now - HOUR_MS, zone)?.start ?? eventSpan(event, zone).start;
  else around = eventSpan(event, zone).start;
  if (!Number.isFinite(around)) return null;
  const list = buildOccurrences([{ account, events: [event] }], { from: around - 2 * DAY_MS, to: around + 2 * DAY_MS, zone, hidden: new Set(), tone, mine, showDeclined: true });
  if (recurrenceId) return list.find((occurrence) => occurrence.recurrenceId === recurrenceId) ?? null;
  return list.find((occurrence) => occurrence.start >= around) ?? list[0] ?? null;
}

type TargetResult = { readonly kind: 'wait' } | { readonly kind: 'missing' } | { readonly kind: 'found'; readonly occurrence: Occurrence };
const MISSING: TargetResult = { kind: 'missing' };
const WAIT: TargetResult = { kind: 'wait' };

function findTarget(set: AccountEvents | undefined, eventId: string, recurrenceId: string | null, now: number, expansion: Expansion): TargetResult {
  if (!set) return MISSING;
  // A reference's "Linked from" names the event by its uid (the same for every guest's copy).
  const event = set.events.find((item) => item.id === eventId) ?? set.events.find((item) => item.uid === eventId);
  if (!event) return set.status === 'ready' ? MISSING : WAIT;
  const occurrence = occurrenceOf(set.account, event, recurrenceId, now, expansion.zone, expansion.tone, expansion.mine);
  return occurrence ? { kind: 'found', occurrence } : MISSING;
}

// ---- hooks ----------------------------------------------------------------------

/** The days a view shows; the list views grow by AGENDA_DAYS at a time. */
function useViewDays(view: View, anchor: PlainDate, weekStart: number, workDays: readonly number[]): { days: readonly PlainDate[]; more: () => void } {
  const anchorKey = isoKey(anchor);
  const [listDays, setListDays] = useState(AGENDA_DAYS);
  useEffect(() => setListDays(AGENDA_DAYS), [anchorKey, view]);
  const days = useMemo(
    () => (LIST_VIEWS.has(view) ? Array.from({ length: listDays }, (_, index) => addDays(anchor, index)) : viewDays(view, anchor, { weekStart, workDays })),
    [view, anchorKey, weekStart, workDays.join(), listDays],
  );
  return { days, more: () => setListDays(listDays + AGENDA_DAYS) };
}

/** The calendars of every account: which show, their colours, and where new events go. */
function useCalendars(accounts: readonly CalendarAccount[], accountIds: readonly string[], primary: string | null) {
  const hiddenNow = useHidden();
  const hiddenKey = [...hiddenNow].join('|');
  const hidden = useMemo(() => hiddenNow, [hiddenKey]);
  const myColors = useMyColors();
  const { lists, refresh } = useWholeLists<Calendar & DataRecord>(accountIds, 'Calendar');
  const records = useStable(accountIds.flatMap((id) => lists.get(id)?.list ?? []));
  const infos = useMemo(() => calendarInfos(accounts, lists, primary, myColors, hidden), [records, accounts, primary, myColors, hidden]);
  const infoMap = useMemo(() => new Map(infos.map((info) => [info.key, info])), [infos]);
  const defaultCalendar = useMemo(() => pickDefault(infos), [infos]);
  const calendarsLoading = accountIds.some((id) => {
    const list = lists.get(id);
    return !list || (list.status === 'loading' && !list.list.length);
  });
  const hiddenAll = useMemo(() => new Set([...hidden, ...infos.filter((info) => info.calendar.isVisible === false).map((info) => info.key)]), [hidden, infos]);
  const toneKey = infos.map((info) => `${info.key}:${info.tone}`).join('|');
  const tone = useMemo((): Tone => (account, calendarId) => EXTRA_TONES[account] ?? infoMap.get(`${account}/${calendarId}`)?.tone ?? colorFor(calendarId), [toneKey]);
  return { infos, infoMap, defaultCalendar, calendarsLoading, hiddenAll, tone, refreshCalendars: refresh };
}

/** Birthdays from contacts, when they're on. */
function useExtras(contactsAccount: string | null) {
  const [birthdaysOn, setBirthdays] = useSetting<boolean>('calendar.birthdays');
  const on = Boolean(birthdaysOn);
  const cards = useStable(useCards(contactsAccount, on));
  const birthdays = useMemo(() => (on && contactsAccount ? birthdayEvents(cards, contactsAccount) : []), [cards, on, contactsAccount]);
  return { birthdaysOn: on, birthdays, setBirthdays };
}

/** Days with events in a range, for the mini month (kept until the events change). */
function useEventDays(sets: readonly EventSet[], expansion: Expansion): (from: PlainDate, to: PlainDate) => ReadonlySet<string> {
  const cache = useMemo(() => new Map<string, ReadonlySet<string>>(), [sets, expansion.hidden, expansion.zone, expansion.mine, expansion.showDeclined]);
  return (start, end) => {
    const key = `${isoKey(start)}/${isoKey(end)}`;
    const known = cache.get(key);
    if (known) return known;
    const list = buildOccurrences(sets, { ...expansion, from: dayStart(addDays(start, -7), expansion.zone), to: dayStart(addDays(end, 7), expansion.zone) });
    const found = occupiedDays(list, expansion.zone);
    cache.set(key, found);
    return found;
  };
}

/**
 * /calendar?account=…&event=…[&rid=…] names an event: `onFound` gets it once
 * its account has loaded (or null when it isn't there). Links without an
 * account (Booking's "open the event") mean my own account.
 */
function useEventTarget(place: Place, primary: string | null, sets: readonly AccountEvents[], now: number, expansion: Expansion, onFound: (occurrence: Occurrence | null) => void): void {
  const account = place.event ? (place.account ?? primary) : null;
  const key = account && place.event ? `${account}|${place.event}|${place.occurrence ?? ''}` : '';
  const set = sets.find((item) => item.account === account);
  const ready = sets.length > 0;
  useEffect(() => {
    if (!key || !place.event || !ready) return;
    const found = findTarget(set, place.event, place.occurrence, now, expansion);
    if (found.kind !== 'wait') onFound(found.kind === 'found' ? found.occurrence : null);
  }, [key, set?.status, set?.events, ready]);
}

/** Keyboard actions reach the open screen through the bridge. */
function useBridge(verbs: ScreenVerbs): void {
  const latest = useRef(verbs);
  latest.current = verbs;
  useEffect(() => {
    screen.value = {
      today: () => latest.current.today(),
      step: (direction) => latest.current.step(direction),
      view: (next) => latest.current.view(next),
      newEvent: () => latest.current.newEvent(),
      print: () => latest.current.print(),
      refresh: () => latest.current.refresh(),
    };
    return () => {
      screen.value = null;
    };
  }, []);
}

/** What's open over the views. */
interface ScreenUi {
  readonly card: CardState | null;
  readonly setCard: (card: CardState | null) => void;
  readonly quick: QuickState | null;
  readonly setQuick: (quick: QuickState | null) => void;
  readonly editor: EditorRequest | null;
  readonly setEditor: (editor: EditorRequest | null) => void;
  readonly dialog: DialogState;
  readonly setDialog: (dialog: DialogState) => void;
  readonly printing: PrintRequest | null;
  readonly setPrinting: (printing: PrintRequest | null) => void;
  readonly pending: PendingCreate | null;
  readonly setPending: (pending: PendingCreate | null) => void;
}

function useScreenUi(): ScreenUi {
  const [card, setCard] = useState<CardState | null>(null);
  const [quick, setQuick] = useState<QuickState | null>(null);
  const [editor, setEditor] = useState<EditorRequest | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [printing, setPrinting] = useState<PrintRequest | null>(null);
  const [pending, setPending] = useState<PendingCreate | null>(null);
  return { card, setCard, quick, setQuick, editor, setEditor, dialog, setDialog, printing, setPrinting, pending, setPending };
}

/** Run a new event asked for while the calendars were loading, once they're in (the loading bar shows meanwhile). */
function usePendingCreate(ui: ScreenUi, waiting: boolean, create: (slot: Slot, at: Anchor | null, full: boolean, prefill?: Prefill) => void): void {
  useEffect(() => {
    const pending = ui.pending;
    if (!pending || waiting) return;
    ui.setPending(null);
    create(pending.slot, pending.at, pending.full, pending.prefill);
  }, [ui.pending, waiting]);
}

// ---- verbs ----------------------------------------------------------------------

/** The address for a change of place (today's date is left out). */
function placeFor(next: Partial<Place>, view: View, anchor: PlainDate, today: PlainDate): string {
  const date = next.date === undefined ? anchor : next.date;
  return placeUrl({
    view: next.view ?? view,
    date: date && sameDate(date, today) ? null : date,
    account: next.account ?? null,
    event: next.event ?? null,
    occurrence: next.occurrence ?? null,
  });
}

interface VerbInput {
  readonly view: View;
  readonly anchor: PlainDate;
  readonly today: PlainDate;
  readonly now: number;
  readonly days: readonly PlainDate[];
  readonly zone: string;
  readonly locale: string;
  readonly phone: boolean;
  readonly infoMap: ReadonlyMap<string, CalendarInfo>;
  readonly defaultCalendar: CalendarInfo | null;
  /** The calendars are still on their way (a new event waits for them). */
  readonly calendarsLoading: boolean;
  readonly accountEvents: readonly AccountEvents[];
  readonly accountIds: readonly string[];
  readonly refreshCalendars: () => void;
  readonly ui: ScreenUi;
}

/** A new event in `slot`: the quick form by the slot, or the full editor (always on phones). */
function startCreate(input: VerbInput, slot: Slot, at: Anchor | null, full: boolean, prefill?: Prefill): void {
  const target = input.defaultCalendar;
  if (!target && input.calendarsLoading) {
    input.ui.setPending({ slot, at, full, ...(prefill ? { prefill } : {}) });
    return;
  }
  if (!target) {
    toast({ message: t('calendar.noWritable'), tone: 'error' });
    return;
  }
  input.ui.setCard(null);
  if (full || input.phone || prefill) input.ui.setEditor({ draft: { ...newDraft(slot, input.zone, target), ...prefill }, occurrence: null });
  else input.ui.setQuick({ slot, anchor: at });
}

/** The next half hour today, or 9:00 on another day. */
function nextSlot(input: VerbInput): Slot {
  const base = sameDate(input.anchor, input.today) ? input.now : toInstant(input.anchor, timeFromMinutes(9 * 60), input.zone);
  const start = Math.ceil(base / (30 * MINUTE_MS)) * 30 * MINUTE_MS;
  return { start, end: start + defaultDuration() * MINUTE_MS, allDay: false };
}

function screenVerbs(input: VerbInput) {
  const { ui, zone } = input;
  const go = (next: Partial<Place>, replace = true) => navigate(placeFor(next, input.view, input.anchor, input.today), { replace });
  const infoOf = (occurrence: Occurrence) => input.infoMap.get(`${occurrence.account}/${occurrence.calendarId}`);
  return {
    go,
    goto: (date: PlainDate, nextView?: View) => {
      if (nextView && nextView !== input.view) void setSetting('calendar.view', nextView);
      go({ date, view: nextView ?? input.view }, false);
    },
    changeView: (nextView: View) => {
      void setSetting('calendar.view', nextView);
      go({ view: nextView });
    },
    stepBy: (direction: -1 | 1) => go({ date: step(input.view, input.anchor, direction) }),
    today: () => go({ date: input.today }),
    open: (occurrence: Occurrence, at: Anchor | null) => {
      ui.setQuick(null);
      ui.setCard({ occurrence, anchor: at });
    },
    edit: (occurrence: Occurrence) => {
      ui.setCard(null);
      ui.setEditor({ draft: draftOf(occurrence.event, infoOf(occurrence)?.key ?? '', zone), occurrence });
    },
    duplicate: (occurrence: Occurrence) => {
      const info = infoOf(occurrence);
      const draft = draftOf(occurrence.event, (writable(info) ? info : input.defaultCalendar)?.key ?? '', zone);
      ui.setCard(null);
      ui.setEditor({ draft: { ...draft, guests: draft.guests.map((guest) => ({ ...guest, status: 'needs-action' })) }, occurrence: null });
    },
    create: (slot: Slot, at: Anchor | null, full = false, prefill?: Prefill) => startCreate(input, slot, at, full, prefill),
    newEvent: () => startCreate(input, nextSlot(input), null, true),
    outOfOffice: (slot: Slot) => {
      if (!input.defaultCalendar) {
        toast({ message: t('calendar.noWritable'), tone: 'error' });
        return;
      }
      const draft = newDraft(slot, zone, input.defaultCalendar);
      ui.setEditor({ draft: { ...draft, title: t('calendar.outOfOffice'), outOfOffice: true, free: false }, occurrence: null });
    },
    /** "Block time" for a to-do: a new event for it (its title, a link back to the task), in the full editor. */
    blockTime: (todo: Todo) => {
      const minutes = defaultDuration();
      const soonest = Math.ceil(input.now / (30 * MINUTE_MS)) * 30 * MINUTE_MS;
      // Before its due time; a task without a time gets the morning of its day.
      const wanted = todo.time === null ? toInstant(todo.day, timeFromMinutes(9 * 60), zone) : todo.time - minutes * MINUTE_MS;
      const start = wanted < input.now ? soonest : wanted;
      ui.setQuick(null);
      startCreate(input, { start, end: start + minutes * MINUTE_MS, allDay: false }, null, true, { title: todo.title, description: taskLink(todo.key) });
    },
    newCalendar: (account: string | null) => {
      if (account) ui.setDialog({ kind: 'calendar', info: null, account });
    },
    print: () => ui.setPrinting({ kind: 'range', title: rangeTitle(input.view, input.days, input.anchor, input.locale), days: input.days }),
    refresh: () => {
      for (const item of input.accountEvents) item.refresh();
      input.refreshCalendars();
    },
  };
}

type Verbs = ReturnType<typeof screenVerbs>;

/** Open the event a link named, on its day; or say it isn't there. */
function showTarget(occurrence: Occurrence | null, verbs: Verbs, zone: string): void {
  if (!occurrence) {
    toast({ message: t('calendar.notFound'), tone: 'error' });
    verbs.go({ account: null, event: null });
    return;
  }
  verbs.open(occurrence, null);
  verbs.go({ date: zonedParts(occurrence.start, zone).date, account: null, event: null });
}

function openNotice(notice: Notice, view: View): void {
  if (notice.eventId) navigate(placeUrl({ view, account: notice.account, event: notice.eventId }));
}

// ---- menus ----------------------------------------------------------------------

function rsvpEntry(occurrence: Occurrence, mine: ReadonlySet<string>): MenuEntry {
  return {
    id: 'rsvp',
    label: t('calendar.rsvp.label'),
    icon: 'calendar-check',
    items: [
      { id: 'yes', label: t('calendar.rsvp.yes'), checked: occurrence.myStatus === 'accepted', run: () => void answer(occurrence, 'accepted', mine) },
      { id: 'maybe', label: t('calendar.rsvp.maybe'), checked: occurrence.myStatus === 'tentative', run: () => void answer(occurrence, 'tentative', mine) },
      { id: 'no', label: t('calendar.rsvp.no'), checked: occurrence.myStatus === 'declined', run: () => void answer(occurrence, 'declined', mine) },
    ],
  };
}

/** An event's menu (right click, long press, or its menu key). */
export function eventMenu(occurrence: Occurrence, info: CalendarInfo | undefined, mine: ReadonlySet<string>, verbs: Pick<Verbs, 'open' | 'edit' | 'duplicate'>): MenuEntry[] {
  const extra = isExtra(occurrence.account);
  const ordinary = !extra && !occurrence.copy;
  const mayAnswer = occurrence.myStatus !== null && !iOrganize(occurrence.base, mine) && Boolean(info?.mayRsvp) && !occurrence.copy;
  const entries: MenuEntry[] = [{ id: 'open', label: t('calendar.menu.open'), icon: 'eye', run: () => verbs.open(occurrence, null) }];
  const copy = occurrence.copy;
  if (copy) entries.push({ id: 'goto', label: copy.kind === 'meet' ? t('calendar.card.openMeet') : t('calendar.card.openItem'), icon: 'external-link', run: () => navigate(copy.url) });
  if (canEdit(occurrence, info, mine)) entries.push({ id: 'edit', label: t('calendar.menu.edit'), icon: 'pencil', shortcut: 'E', run: () => verbs.edit(occurrence) });
  if (mayAnswer) entries.push(rsvpEntry(occurrence, mine));
  if (ordinary) entries.push({ id: 'duplicate', label: t('calendar.menu.duplicate'), icon: 'copy', run: () => verbs.duplicate(occurrence) });
  if (!extra) entries.push({ id: 'link', label: t('calendar.menu.copyLink'), icon: 'link', run: () => void copyLink(occurrence) });
  entries.push({ id: 'export', label: t('calendar.menu.export'), icon: 'download', run: () => download([occurrence.base], occurrence.event.title || t('calendar.untitled')) });
  if (ordinary && writable(info)) {
    entries.push({ kind: 'separator' }, { id: 'delete', label: t('calendar.menu.delete'), icon: 'trash', danger: true, run: () => void remove(occurrence, mine) });
  }
  return entries;
}

/** A to-do's menu: open the task, block time for it, tick it, move it. */
export function todoMenu(todo: Todo, todos: TodoCtx, today: PlainDate, verbs: Pick<Verbs, 'blockTime'>): MenuEntry[] {
  const entries: MenuEntry[] = [
    { id: 'open', label: t('calendar.todo.open'), icon: 'external-link', run: () => openTask(todo, navigate) },
    { id: 'block', label: t('calendar.todo.block'), icon: 'calendar-plus', run: () => verbs.blockTime(todo) },
  ];
  if (!mayChange(todo)) return entries;
  // The to-do shows its own toast when a change fails; the menu needn't say so again.
  const quiet = (work: Promise<void>) => void work.catch(() => undefined);
  const days = quickDays(today);
  const move = (id: string, label: string, day: PlainDate): MenuEntry => ({
    id,
    label,
    icon: 'calendar-days',
    disabled: sameDate(todo.dueDay, day),
    run: () => quiet(todos.moveTo(todo, day)),
  });
  entries.push(
    { id: 'tick', label: todo.done ? t('calendar.todo.reopen') : t('calendar.todo.tick'), icon: todo.done ? 'undo' : 'check', run: () => quiet(todos.tick(todo)) },
    { kind: 'separator' },
    move('today', t('calendar.todo.dueToday'), days.today),
    move('tomorrow', t('calendar.todo.dueTomorrow'), days.tomorrow),
    move('nextWeek', t('calendar.todo.dueNextWeek'), days.nextWeek),
  );
  return entries;
}

/** An empty slot's menu. */
export function slotMenu(slot: Slot, zone: string, verbs: Pick<Verbs, 'create' | 'outOfOffice' | 'goto'>): MenuEntry[] {
  const day = zonedParts(slot.start, zone).date;
  const allDay: Slot = { start: dayStart(day, zone), end: dayStart(addDays(day, 1), zone), allDay: true };
  const entries: MenuEntry[] = [
    { id: 'new', label: t('calendar.menu.newHere'), icon: 'plus', run: () => verbs.create(slot, null) },
    { id: 'full', label: t('calendar.menu.newFull'), icon: 'calendar-plus', run: () => verbs.create(slot, null, true) },
  ];
  if (!slot.allDay) entries.push({ id: 'allday', label: t('calendar.menu.newAllDay'), icon: 'calendar', run: () => verbs.create(allDay, null, true) });
  entries.push(
    { id: 'ooo', label: t('calendar.menu.outOfOffice'), icon: 'plane', run: () => verbs.outOfOffice(slot.allDay ? slot : allDay) },
    { kind: 'separator' },
    { id: 'day', label: t('calendar.menu.showDay'), icon: 'calendar-days', run: () => verbs.goto(day, 'day') },
  );
  return entries;
}

// ---- the screen -----------------------------------------------------------------

export default function CalendarScreen({ query }: Readonly<RouteProps>) {
  registerCalendarIcons();
  const me = useMe();
  const size = useBreakpoint();
  const locale = formatLocale();
  const zone = useDisplayZone();
  const secondZone = useSecondZone();
  const weekStart = useWeekStart();
  const workDays = useWorkDays();
  const [weekNumbers] = useSetting<boolean>('calendar.weekNumbers');
  const [showDeclined] = useSetting<boolean>('calendar.showDeclined');
  const now = useNow();
  const today = zonedParts(now, zone).date;

  // Where we are.
  const place = readPlace(query);
  const view: View = place.view ?? defaultView(size === 'phone');
  const anchor = place.date ?? today;
  const { days, more } = useViewDays(view, anchor, weekStart, workDays);

  // Calendars and events.
  const { session, failed: sessionFailed, retry: retrySession } = useJmapSession();
  const accounts = useMemo(() => calendarAccounts(session), [session]);
  const accountKey = accounts.map((account) => account.id).join('|');
  const accountIds = useMemo(() => accounts.map((account) => account.id), [accountKey]);
  const primary = accounts[0]?.id ?? null;
  const contactsAccount = session?.primaryAccounts[CAPABILITIES.contacts] ?? null;
  const { infos, infoMap, defaultCalendar, calendarsLoading, hiddenAll, tone, refreshCalendars } = useCalendars(accounts, accountIds, primary);
  const waitingForCalendars = (!session && !sessionFailed) || calendarsLoading;
  const accountEvents = useEvents(accountIds);
  const mine = useMyAddresses(primary, [me?.mail?.primary ?? null]);
  const stalwartSettings = useCalendarSettings(primary);
  const { notices, dismiss, dismissAll } = useNotices(primary);
  const extras = useExtras(contactsAccount);
  const eventLists = useStable(accountEvents.map((item) => item.events));
  const pendingLists = useStable(accountEvents.map((item) => item.pending));
  const planner = me?.flags['planner'] === true;
  const [todosSetting, setTodosSetting] = useSetting<boolean>(TODOS_SETTING);
  const sets = useMemo(() => eventSets(accountEvents, extras.birthdays, planner), [eventLists, pendingLists, extras.birthdays, planner]);
  const expansion: Expansion = { zone, hidden: hiddenAll, tone, mine, showDeclined: Boolean(showDeclined) };
  const from = dayStart(addDays(days[0] ?? anchor, -1), zone);
  const to = dayStart(addDays(days[days.length - 1] ?? anchor, 2), zone);
  const occurrences = useMemo(() => buildOccurrences(sets, { ...expansion, from, to }), [sets, from, to, zone, hiddenAll, tone, mine, showDeclined]);
  const shown = useMemo(() => visibleFor(view, occurrences), [occurrences, view]);
  const eventDays = useEventDays(sets, expansion);
  const primaryEvents = accountEvents.find((item) => item.account === primary);
  const invitations = useMemo(() => pendingInvitations(primaryEvents, now, expansion), [eventLists, primary, mine, Math.floor(now / HOUR_MS), zone, hiddenAll, tone]);
  // To-dos for the days on screen (not the year: it shows none). Titles of sealed tasks come from their hidden copies.
  const titles = useMemo(() => (planner ? copyTitles(eventLists.flat()) : new Map<string, string>()), [eventLists, planner]);
  const firstDay = days[0] ?? anchor;
  const lastDay = days[days.length - 1] ?? anchor;
  const todos = useTodos({
    on: planner && todosSetting !== false && view !== 'year',
    username: me?.user.username ?? '',
    // Overdue open tasks come whatever the range (they show on today).
    from: firstDay,
    to: lastDay,
    zone,
    today,
    now,
    titles,
  });

  // What's open, and what the screen can do.
  const ui = useScreenUi();
  const [asideOpen, setAsideOpen] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const verbs = screenVerbs({ view, anchor, today, now, days, zone, locale, phone: size === 'phone', infoMap, defaultCalendar, calendarsLoading: waitingForCalendars, accountEvents, accountIds, refreshCalendars, ui });
  usePendingCreate(ui, waitingForCalendars, verbs.create);
  useBridge({ today: verbs.today, step: verbs.stepBy, view: verbs.changeView, newEvent: verbs.newEvent, print: verbs.print, refresh: verbs.refresh });
  useEventTarget(place, primary, accountEvents, now, expansion, (occurrence) => showTarget(occurrence, verbs, zone));
  // Close the card when its event is gone.
  useEffect(() => {
    if (ui.card && eventGone(ui.card.occurrence, accountEvents)) ui.setCard(null);
  }, [ui.card, eventLists]);
  const liveCard = ui.card ? liveOccurrence(ui.card.occurrence, occurrences, invitations) : null;

  const ctx: CalendarCtx = {
    zone,
    secondZone,
    locale,
    now,
    today,
    weekStart,
    workDays,
    weekNumbers: Boolean(weekNumbers),
    size,
    mine,
    calendars: infoMap,
    contactsAccount,
    defaultCalendar,
    occurrences: shown,
    view,
    anchor,
    goto: verbs.goto,
    open: verbs.open,
    edit: verbs.edit,
    create: verbs.create,
    move: (occurrence, minutes, grow) => move(occurrence, minutes, grow, mine),
    menuFor: (occurrence) => eventMenu(occurrence, infoMap.get(`${occurrence.account}/${occurrence.calendarId}`), mine, verbs),
    slotMenu: (slot) => slotMenu(slot, zone, verbs),
    todos,
    todoMenu: (todo) => (todos ? todoMenu(todo, todos, today, verbs) : []),
  };

  const events = loadState(accountEvents);
  const loading = events.loading || waitingForCalendars;
  const failed = events.failed || sessionFailed;
  const desktop = size === 'desktop';
  const allEvents = (info: CalendarInfo): readonly CalendarEvent[] => (accountEvents.find((item) => item.account === info.account)?.events ?? []).filter((event) => event.calendarIds?.[info.calendar.id]);
  const aside = (
    <Aside
      calendars={infos}
      hidden={hiddenAll}
      eventDays={eventDays}
      invitations={invitations}
      notices={notices}
      onDismissNotice={dismiss}
      onDismissAll={dismissAll}
      onOpenNotice={(notice) => {
        dismiss(notice);
        setDrawer(false);
        openNotice(notice, view);
      }}
      onNewEvent={verbs.newEvent}
      onNewCalendar={() => verbs.newCalendar(primary)}
      onEditCalendar={(info) => ui.setDialog({ kind: 'calendar', info, account: info.account })}
      onImport={() => ui.setDialog({ kind: 'import' })}
      onSubscribe={() => ui.setDialog({ kind: 'subscribe' })}
      onSettings={() => ui.setDialog({ kind: 'settings' })}
      birthdays={extras.birthdaysOn}
      onBirthdays={extras.setBirthdays}
      allEvents={allEvents}
      {...(planner ? { todos: todosSetting !== false, onTodos: setTodosSetting } : {})}
    />
  );

  return (
    <CalendarContext.Provider value={ctx}>
      <div class="cal-screen" data-size={size}>
        <h1 class="sr-only">{t('calendar.title')}</h1>
        {desktop && asideOpen ? aside : null}
        <div class="cal-main">
          <Toolbar
            days={days}
            onView={verbs.changeView}
            onStep={verbs.stepBy}
            onToday={verbs.today}
            onAside={desktop ? () => setAsideOpen(!asideOpen) : () => setDrawer(true)}
            asideOpen={desktop ? asideOpen : drawer}
            onPrint={verbs.print}
            onSettings={() => ui.setDialog({ kind: 'settings' })}
            onRefresh={() => {
              verbs.refresh();
              todos?.refresh();
            }}
            loading={loading}
          />
          <ViewArea
            view={view}
            days={days}
            occurrences={shown}
            failed={failed}
            onRetry={() => (sessionFailed ? retrySession() : verbs.refresh())}
            onMore={more}
            onStep={verbs.stepBy}
          />
        </div>
        {desktop ? null : <SmallScreenParts drawer={drawer} onCloseDrawer={() => setDrawer(false)} aside={aside} onNewEvent={verbs.newEvent} />}
        <Overlays ui={ui} card={liveCard} onEdit={verbs.edit} onDuplicate={verbs.duplicate} settings={stalwartSettings} />
        <DialogHost
          dialog={ui.dialog}
          onClose={() => ui.setDialog(null)}
          onImport={() => ui.setDialog({ kind: 'import' })}
          primary={primary}
          settings={stalwartSettings}
          infos={infos}
          defaultKey={defaultCalendar?.key ?? null}
          zone={zone}
          locale={locale}
        />
        <ChoiceHost />
      </div>
    </CalendarContext.Provider>
  );
}

/** Swiping toward the start goes back (forward on right-to-left pages). */
function swipeStep(side: SwipeSide): -1 | 1 {
  const rtl = document.documentElement.dir === 'rtl';
  return (side === 'start') !== rtl ? -1 : 1;
}

function ViewBody({ view, days, occurrences, onMore }: Readonly<{ view: View; days: readonly PlainDate[]; occurrences: readonly Occurrence[]; onMore: () => void }>) {
  if (GRID_VIEWS.has(view)) return <TimeGrid days={days} occurrences={occurrences} />;
  if (view === 'month') return <MonthView days={days} occurrences={occurrences} />;
  if (view === 'year') return <YearView days={days} occurrences={occurrences} />;
  return <AgendaView days={days} occurrences={occurrences} onMore={onMore} tasks={view === 'tasks'} />;
}

interface ViewAreaProps {
  readonly view: View;
  readonly days: readonly PlainDate[];
  readonly occurrences: readonly Occurrence[];
  readonly failed: boolean;
  readonly onRetry: () => void;
  readonly onMore: () => void;
  readonly onStep: (direction: -1 | 1) => void;
}

/** The view, or the error when nothing loaded. Swipe sideways on touch screens to go back or on. */
function ViewArea(props: ViewAreaProps) {
  const box = useRef<HTMLDivElement>(null);
  const [swipe, setSwipe] = useState(0);
  const onStep = useRef(props.onStep);
  onStep.current = props.onStep;
  const swiper = useMemo(
    () =>
      swipeTracker({
        width: () => box.current?.clientWidth ?? 1,
        threshold: 0.22,
        enabled: () => true,
        onChange: (state) => setSwipe(state.offset),
        onCommit: (side) => onStep.current(swipeStep(side)),
      }),
    [],
  );
  if (props.failed) return <ErrorState title={t('calendar.error.loadTitle')} body={t('calendar.error.loadBody')} onRetry={props.onRetry} />;
  return (
    <div
      ref={box}
      class="cal-views"
      data-view={props.view}
      data-swiping={swipe ? '' : undefined}
      style={swipe ? { transform: `translateX(${Math.round(swipe * 0.35)}px)` } : undefined}
      onPointerDown={(event) => swiper.down(event)}
      onPointerMove={(event) => swiper.move(event)}
      onPointerUp={() => swiper.up()}
      onPointerCancel={() => swiper.cancel()}
    >
      <ViewBody view={props.view} days={props.days} occurrences={props.occurrences} onMore={props.onMore} />
    </div>
  );
}

/** Tablets and phones: the side column in a drawer; phones also get the new-event button. */
/**
 * Phones and tablets: the side column is a drawer, so New event (its first
 * button) floats over the view instead.
 */
function SmallScreenParts(props: Readonly<{ drawer: boolean; onCloseDrawer: () => void; aside: ComponentChildren; onNewEvent: () => void }>) {
  return (
    <>
      <Dialog open={props.drawer} onClose={props.onCloseDrawer} title={t('calendar.toolbar.calendars')} size="sm" variant="sheet" class="cal-drawer">
        {props.aside}
      </Dialog>
      <IconButton icon="plus" label={t('calendar.newEvent')} shortcut="C" variant="primary" size="lg" class="cal-fab" onClick={props.onNewEvent} />
    </>
  );
}

/** The card, quick create, editor and print sheet. */
function Overlays(props: Readonly<{ ui: ScreenUi; card: Occurrence | null; onEdit: (occurrence: Occurrence) => void; onDuplicate: (occurrence: Occurrence) => void; settings: unknown }>) {
  const { ui } = props;
  return (
    <>
      {props.card ? (
        <EventCard
          occurrence={props.card}
          anchor={ui.card?.anchor ?? null}
          onClose={() => ui.setCard(null)}
          onEdit={props.onEdit}
          onDuplicate={props.onDuplicate}
          onPrint={(occurrence) => ui.setPrinting({ kind: 'event', occurrence })}
        />
      ) : null}
      {ui.quick ? (
        <QuickCreate
          slot={ui.quick.slot}
          anchor={ui.quick.anchor}
          onClose={() => ui.setQuick(null)}
          onMore={(draft) => {
            ui.setQuick(null);
            ui.setEditor({ draft, occurrence: null });
          }}
        />
      ) : null}
      {ui.editor ? <Editor request={ui.editor} onClose={() => ui.setEditor(null)} settings={props.settings} /> : null}
      {ui.printing ? <PrintSheet request={ui.printing} onDone={() => ui.setPrinting(null)} /> : null}
    </>
  );
}

interface DialogHostProps {
  readonly dialog: DialogState;
  readonly onClose: () => void;
  readonly onImport: () => void;
  readonly primary: string | null;
  readonly settings: unknown;
  readonly infos: readonly CalendarInfo[];
  readonly defaultKey: string | null;
  readonly zone: string;
  readonly locale: string;
}

function DialogHost(props: DialogHostProps) {
  const { dialog } = props;
  switch (dialog?.kind) {
    case 'calendar': {
      // The calendar as it is now, not as it was when the dialog opened (the dialog keeps what's edited).
      const info = dialog.info ? (props.infos.find((item) => item.key === dialog.info?.key) ?? dialog.info) : null;
      return <CalendarDialog info={info} account={dialog.account} onClose={props.onClose} />;
    }
    case 'settings':
      return <SettingsDialog account={props.primary} settings={props.settings} onClose={props.onClose} />;
    case 'import':
      return <ImportDialog calendars={props.infos} defaultKey={props.defaultKey} zone={props.zone} locale={props.locale} onClose={props.onClose} />;
    case 'subscribe':
      return <SubscribeDialog onClose={props.onClose} onImport={props.onImport} />;
    default:
      return null;
  }
}
