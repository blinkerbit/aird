// The calendar's data, through the engine's JMAP client: accounts that have
// calendars (mine, and ones people share with me), their calendars, every event
// (repeats are expanded in the page, see model/recur.ts), and changes.
import { signal } from '@preact/signals';
import type { Signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useMemo, useState } from 'preact/hooks';
import { CAPABILITIES, getEngine, isEngineError } from '@engine';
import type { ChangeHandle, DataRecord, Engine, JmapSession, Where } from '@engine';
import { t } from '@shell';
import type { Calendar, CalendarEvent, ParticipantIdentity } from './model/types';

export interface CalendarAccount {
  readonly id: string;
  readonly name: string;
  readonly personal: boolean;
  readonly readOnly: boolean;
}

/** Accounts with calendars: the primary one first, then shared ones by name. */
export function calendarAccounts(session: JmapSession | null): CalendarAccount[] {
  if (!session) return [];
  const primary = session.primaryAccounts[CAPABILITIES.calendars];
  const out: CalendarAccount[] = [];
  for (const [id, account] of Object.entries(session.accounts)) {
    if (!(CAPABILITIES.calendars in account.accountCapabilities)) continue;
    out.push({ id, name: account.name, personal: id === primary || account.isPersonal, readOnly: account.isReadOnly });
  }
  return out.sort((a, b) => Number(b.id === primary) - Number(a.id === primary) || a.name.localeCompare(b.name));
}

/**
 * The JMAP session (accounts and what each can do): asked for when the screen
 * opens (the engine fetches it only when someone asks), then kept current.
 */
export function useJmapSession(): { session: JmapSession | null; failed: boolean; retry: () => void } {
  const engine = getEngine();
  const [fetched, setFetched] = useState<JmapSession | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    engine.jmapSession().then(
      (session) => {
        if (live) setFetched(session);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [engine, attempt]);
  const session = engine.session.value ?? fetched;
  return { session, failed: failed && !session, retry: () => setAttempt((count) => count + 1) };
}

export const eventWhere = (account: string): Where => ({ source: 'jmap', account, type: 'CalendarEvent' });
export const calendarWhere = (account: string): Where => ({ source: 'jmap', account, type: 'Calendar' });

// ---- small types the engine lists whole: Calendar, ParticipantIdentity -------

export type LoadStatus = 'loading' | 'ready' | 'error';

export interface WholeList<T> {
  readonly list: T[];
  readonly status: LoadStatus;
}

/**
 * Every record of a type the engine lists whole (/get ids:null), per account,
 * kept current by the engine; refresh() asks again.
 */
export function useWholeLists<T extends DataRecord>(accounts: readonly string[], type: string): { lists: ReadonlyMap<string, WholeList<T>>; refresh: () => void } {
  const engine = getEngine();
  const key = accounts.join('|');
  const queries = useMemo(() => accounts.map((account) => ({ account, live: engine.query({ source: 'jmap', account, type, pageSize: 500 }) })), [engine, key, type]);
  useLayoutEffect(
    () => () => {
      for (const query of queries) query.live.close();
    },
    [queries],
  );
  const lists = new Map<string, WholeList<T>>();
  for (const query of queries) {
    const view = query.live.view.value;
    const where: Where = { source: 'jmap', account: query.account, type };
    const list: T[] = [];
    for (const id of view.ids) {
      const record = id ? engine.record<T>(where, id).value : null;
      if (record) list.push(record);
    }
    lists.set(query.account, { list, status: view.status });
  }
  return {
    lists,
    refresh: () => {
      for (const query of queries) query.live.refresh();
    },
  };
}

// ---- notifications: CalendarEventNotification, ShareNotification ------------
// Listed with <Type>/get ids:null (the gateway forwards no /query for them);
// engine.watch keeps the records current, and the list is asked again after our
// own changes, when the window gets focus, and every few minutes while the page
// is visible.

interface Listing<T> {
  readonly ids: readonly string[];
  readonly records: ReadonlyMap<string, T>;
  readonly status: LoadStatus;
}

const EMPTY_LISTING: Listing<never> = { ids: [], records: new Map<string, never>(), status: 'loading' };
const REFRESH_MS = 3 * 60_000;

interface Listings {
  readonly signals: Map<string, Signal<Listing<DataRecord>>>;
  readonly watches: Map<string, { close(): void }>;
}

/** Per engine, so a new one (signing in again) starts from nothing. */
const byEngine = new WeakMap<Engine, Listings>();

function listingsOf(engine: Engine): Listings {
  let found = byEngine.get(engine);
  if (!found) {
    found = { signals: new Map(), watches: new Map() };
    byEngine.set(engine, found);
  }
  return found;
}

function listingSignal(account: string, type: string) {
  const { signals } = listingsOf(getEngine());
  const key = `${account}/${type}`;
  let found = signals.get(key);
  if (!found) {
    found = signal<Listing<DataRecord>>(EMPTY_LISTING);
    signals.set(key, found);
  }
  return found;
}

/** Ask the server for every record of a type in an account (again). */
export async function relist(account: string, type: string): Promise<void> {
  const target = listingSignal(account, type);
  try {
    const [reply] = await getEngine().jmap([[`${type}/get`, { accountId: account, ids: null }]]);
    const list = Array.isArray(reply?.list) ? (reply.list as DataRecord[]) : [];
    const ids = list.map((record) => record.id);
    target.value = { ids, records: new Map(list.map((record) => [record.id, record])), status: 'ready' };
    const key = `${account}/${type}`;
    const { watches } = listingsOf(getEngine());
    watches.get(key)?.close();
    watches.set(key, getEngine().watch({ source: 'jmap', account, type }, ids));
  } catch {
    target.value = { ...target.value, status: 'error' };
  }
}

function readListing<T extends DataRecord>(account: string, type: string): { list: T[]; status: Listing<T>['status'] } {
  const listing = listingSignal(account, type).value;
  const engine = getEngine();
  const where = { source: 'jmap', account, type };
  const list: T[] = [];
  for (const id of listing.ids) {
    const live = engine.record<T>(where, id).value;
    if (live === null) continue; // deleted
    const record = live ?? (listing.records.get(id) as T | undefined);
    if (record) list.push(record);
  }
  return { list, status: listing.status };
}

/** Every record of a type with no /query in each account, kept fresh. */
export function useListings<T extends DataRecord>(accounts: readonly string[], type: string): ReadonlyMap<string, { list: T[]; status: Listing<T>['status'] }> {
  const key = accounts.join('|');
  useEffect(() => {
    for (const account of accounts) void relist(account, type);
    const again = () => {
      if (document.visibilityState === 'hidden') return;
      for (const account of accounts) void relist(account, type);
    };
    const timer = setInterval(again, REFRESH_MS);
    globalThis.addEventListener('focus', again);
    return () => {
      clearInterval(timer);
      globalThis.removeEventListener('focus', again);
    };
  }, [key, type]);
  const out = new Map<string, { list: T[]; status: Listing<T>['status'] }>();
  for (const account of accounts) out.set(account, readListing<T>(account, type));
  return out;
}

export function useListing<T extends DataRecord>(account: string | null, type: string): { list: T[]; status: Listing<T>['status'] } {
  const found = useListings<T>(account ? [account] : [], type);
  return (account ? found.get(account) : undefined) ?? { list: [], status: 'ready' };
}

export function sortCalendars(list: readonly Calendar[]): Calendar[] {
  return [...list].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.name ?? '').localeCompare(b.name ?? ''));
}

// ---- Stalwart's calendar settings (x:CalendarSettings: /get and /set only) ----

const calendarSettings = signal<ReadonlyMap<string, unknown>>(new Map());

export async function loadCalendarSettings(account: string): Promise<void> {
  try {
    const [reply] = await getEngine().jmap([['x:CalendarSettings/get', { accountId: account, ids: null }]]);
    const record = Array.isArray(reply?.list) ? (reply.list as unknown[])[0] : undefined;
    calendarSettings.value = new Map(calendarSettings.peek()).set(account, record ?? null);
  } catch (error) {
    // Keep what we had, or have none: working hours fall back to the week's work days.
    if (!calendarSettings.peek().has(account)) calendarSettings.value = new Map(calendarSettings.peek()).set(account, null);
    if (isEngineError(error) && error.jmapType === 'unknownMethod') settingsMissing.value = new Set([...settingsMissing.peek(), account]);
  }
}

/**
 * Accounts whose Stalwart settings can't be reached, so working hours can't be
 * set there (the engine refuses x: methods while the session lists Stalwart's
 * capability only for the account).
 */
export const settingsMissing = signal<ReadonlySet<string>>(new Set());

/** Stalwart's calendar settings record: undefined until it has loaded, null when there's none. */
export function useCalendarSettings(account: string | null): unknown {
  useEffect(() => {
    if (account) void loadCalendarSettings(account);
  }, [account]);
  return account ? calendarSettings.value.get(account) : undefined;
}

// ---- events ------------------------------------------------------------------

export interface AccountEvents {
  readonly account: string;
  readonly events: CalendarEvent[];
  /** Created here, not yet confirmed by the server. */
  readonly pending: CalendarEvent[];
  readonly status: LoadStatus;
  readonly stale: boolean;
  refresh(): void;
}

const EVENT_SORT = [{ property: 'start', isAscending: true }] as const;

/**
 * Every event of each account (all of them: Stalwart's query neither expands
 * repeats nor matches a range against them, so the page expands them itself).
 */
export function useEvents(accounts: readonly string[]): AccountEvents[] {
  const engine = getEngine();
  const key = accounts.join('|');
  const queries = useMemo(
    () => accounts.map((account) => ({ account, live: engine.query({ ...eventWhere(account), sort: EVENT_SORT, pageSize: 500 }), asked: 0 })),
    [engine, key],
  );
  useLayoutEffect(
    () => () => {
      for (const query of queries) query.live.close();
    },
    [queries],
  );
  const out = queries.map((query): AccountEvents => {
    const view = query.live.view.value;
    const where = eventWhere(query.account);
    const events: CalendarEvent[] = [];
    for (const id of view.ids) {
      if (!id) continue;
      const record = engine.record<CalendarEvent & DataRecord>(where, id).value;
      if (record) events.push(record);
    }
    return {
      account: query.account,
      events,
      pending: view.pending as unknown as CalendarEvent[],
      status: view.status,
      stale: view.stale,
      refresh: () => query.live.refresh(),
    };
  });
  // Load every row, not only the first page.
  useEffect(() => {
    for (const query of queries) {
      const view = query.live.view.peek();
      const total = view.total ?? 0;
      if (total > view.ids.length || view.ids.includes(undefined)) {
        if (query.asked !== total) {
          query.asked = total;
          query.live.show(0, total);
        }
      }
    }
  });
  return out;
}

// ---- my addresses ----------------------------------------------------------

/** My calendar addresses (lower-cased): the identities the server schedules as. */
export function useMyAddresses(account: string | null, fallback: readonly (string | null | undefined)[]): ReadonlySet<string> {
  const { lists } = useWholeLists<ParticipantIdentity & DataRecord>(account ? [account] : [], 'ParticipantIdentity');
  const list = (account ? lists.get(account)?.list : undefined) ?? [];
  const key = list.map((identity) => identity.calendarAddress).join('|') + fallback.join('|');
  return useMemo(() => {
    const out = new Set<string>();
    for (const identity of list) if (identity.calendarAddress) out.add(identity.calendarAddress.replace(/^mailto:/i, '').toLowerCase());
    for (const address of fallback) if (address) out.add(address.toLowerCase());
    return out;
  }, [key]);
}

// ---- changes ---------------------------------------------------------------

export interface SaveOptions {
  /** Let the server email guests (invitations, updates, cancellations). */
  readonly notify?: boolean;
  readonly label?: string;
}

function eventArgs(notify: boolean | undefined) {
  return notify ? { sendSchedulingMessages: true } : { sendSchedulingMessages: false };
}

export function createEvent(account: string, event: Readonly<Record<string, unknown>>, options: SaveOptions = {}): ChangeHandle {
  return getEngine().change({
    ...eventWhere(account),
    create: { e: event },
    args: eventArgs(options.notify),
    label: options.label ?? t('calendar.change.create'),
  });
}

export function updateEvent(account: string, id: string, patch: Readonly<Record<string, unknown>>, options: SaveOptions = {}): ChangeHandle {
  return getEngine().change({
    ...eventWhere(account),
    update: { [id]: patch },
    args: eventArgs(options.notify),
    label: options.label ?? t('calendar.change.update'),
  });
}

/**
 * How long a delete waits before it's sent: as long as the Undo toast shows
 * (8 s in the kit), so Undo cancels it outright. A sent delete can't be undone.
 */
const UNDO_HOLD_MS = 8000;

export function destroyEvent(account: string, id: string, options: SaveOptions = {}): ChangeHandle {
  return getEngine().change({
    ...eventWhere(account),
    destroy: [id],
    args: eventArgs(options.notify),
    holdMs: UNDO_HOLD_MS,
    label: options.label ?? t('calendar.change.delete'),
  });
}

export interface CalendarChange {
  readonly create?: Record<string, unknown>;
  readonly update?: { readonly id: string; readonly patch: Record<string, unknown> };
  readonly destroy?: string;
  readonly args?: Readonly<Record<string, unknown>>;
}

export function changeCalendar(account: string, spec: CalendarChange, label: string): ChangeHandle {
  const handle = getEngine().change({
    ...calendarWhere(account),
    ...(spec.create ? { create: { c: spec.create } } : {}),
    ...(spec.update ? { update: { [spec.update.id]: spec.update.patch } } : {}),
    ...(spec.destroy ? { destroy: [spec.destroy] } : {}),
    args: { ...(spec.destroy ? { onDestroyRemoveEvents: true } : {}), ...spec.args },
    label,
  });
  void handle.done.then(
    () => relist(account, 'Calendar'),
    () => relist(account, 'Calendar'),
  );
  return handle;
}

/** A readable message for a failed change. */
export function failureText(error: unknown): string {
  if (isEngineError(error)) {
    if (error.code === 'offline') return t('calendar.error.offline');
    if (error.code === 'forbidden') return t('calendar.error.forbidden');
    if (error.code === 'rate_limited') return t('calendar.error.busy');
  }
  return t('calendar.error.generic');
}
