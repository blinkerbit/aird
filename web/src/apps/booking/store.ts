// What the booking screens show: the person's pages (with their meeting types)
// and their bookings, kept in signals so every pane sees one copy. Changes show
// at once; deleting waits a few seconds with Undo before it is sent.
import { batch, signal } from '@preact/signals';
import type { BookingHostView, BookingPage, BookingType } from '@contracts/wire.generated';
import { toast } from '@kit/toast';
import { t } from '@shell';
import * as api from './api';
import type { BookingFilter } from './api';

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

/** How long a delete waits for Undo before it is sent. */
export const UNDO_MS = 8000;

export const pages = signal<readonly BookingPage[]>([]);
export const pagesState = signal<LoadState>('idle');
export const pagesError = signal<unknown>(null);

export interface BookingsView {
  readonly state: LoadState;
  readonly list: readonly BookingHostView[];
  readonly error: unknown;
}
const EMPTY_VIEW: BookingsView = { state: 'idle', list: [], error: null };
export const bookings = signal<Readonly<Record<BookingFilter, BookingsView>>>({ upcoming: EMPTY_VIEW, past: EMPTY_VIEW, cancelled: EMPTY_VIEW });
/** Bookings opened by link that no list holds. */
export const extraBookings = signal<ReadonlyMap<string, BookingHostView>>(new Map());
/** Bookings opened by link that couldn't be fetched, with why. */
export const linkErrors = signal<ReadonlyMap<string, unknown>>(new Map());

/** Pages and types deleted but not sent yet (still within Undo). */
export const hidden = signal<ReadonlySet<string>>(new Set());

let pagesLoad: Promise<void> | null = null;
const bookingLoads = new Map<BookingFilter, Promise<void>>();

/** Forget everything (tests, sign-out). */
export function resetStore(): void {
  batch(() => {
    pages.value = [];
    pagesState.value = 'idle';
    pagesError.value = null;
    bookings.value = { upcoming: EMPTY_VIEW, past: EMPTY_VIEW, cancelled: EMPTY_VIEW };
    extraBookings.value = new Map();
    linkErrors.value = new Map();
    hidden.value = new Set();
  });
  pagesLoad = null;
  bookingLoads.clear();
}

export function loadPages(force = false): Promise<void> {
  if (pagesLoad && !force) return pagesLoad;
  if (pagesState.value !== 'ready') pagesState.value = 'loading';
  const load = api.listPages().then(
    (reply) => {
      batch(() => {
        pages.value = reply.pages;
        pagesState.value = 'ready';
        pagesError.value = null;
      });
    },
    (error: unknown) => {
      batch(() => {
        // Keep what was shown; only an empty screen turns into an error.
        if (pagesState.value !== 'ready') pagesState.value = 'error';
        pagesError.value = error;
      });
      pagesLoad = null;
    },
  );
  pagesLoad = load;
  return load;
}

export function pageById(id: string | null | undefined): BookingPage | null {
  return (id && pages.value.find((page) => page.id === id)) || null;
}

/** Put a page as the server now has it (created or changed). */
export function putPage(page: BookingPage): void {
  const list = pages.value;
  const at = list.findIndex((item) => item.id === page.id);
  pages.value = at < 0 ? [...list, page] : list.map((item) => (item.id === page.id ? page : item));
}

/** Fetch one page again (after the server refused a change made on an older copy). */
export async function refreshPage(id: string): Promise<void> {
  try {
    putPage(await api.getPage(id));
  } catch {
    // Keep what is shown; the next change will say what's wrong.
  }
}

/** Put a meeting type into its page. */
export function putType(type: BookingType): void {
  const page = pageById(type.pageId);
  if (!page) return;
  const at = page.types.findIndex((item) => item.id === type.id);
  const types = at < 0 ? [...page.types, type] : page.types.map((item) => (item.id === type.id ? type : item));
  putPage({ ...page, types: sortTypes(types) });
}

export function sortTypes(types: readonly BookingType[]): BookingType[] {
  return [...types].sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
}

function setHidden(id: string, on: boolean): void {
  const next = new Set(hidden.value);
  if (on) next.add(id);
  else next.delete(id);
  hidden.value = next;
}

export interface DeferredRemove {
  readonly id: string;
  /** Already translated: "Deleted Intro call". */
  readonly message: string;
  readonly send: () => Promise<unknown>;
  /** Already translated, for a refusal the person can act on; else the generic failure. */
  readonly explain?: (error: unknown) => string | null;
  readonly onSent?: () => void;
}

/**
 * Hide something at once and delete it on the server after the Undo window.
 * Undo (or a refusal) brings it back.
 */
export function removeLater(remove: DeferredRemove): void {
  setHidden(remove.id, true);
  let undone = false;
  const timer = setTimeout(() => {
    if (undone) return;
    remove.send().then(
      () => {
        setHidden(remove.id, false);
        remove.onSent?.();
      },
      (error: unknown) => {
        setHidden(remove.id, false);
        toast({ message: remove.explain?.(error) ?? t('booking.error.deleteFailed'), tone: 'error' });
      },
    );
  }, UNDO_MS);
  toast({
    message: remove.message,
    timeoutMs: UNDO_MS,
    undo: () => {
      undone = true;
      clearTimeout(timer);
      setHidden(remove.id, false);
    },
  });
}

/** Drop a page from the list once the server deleted it. */
export function forgetPage(id: string): void {
  pages.value = pages.value.filter((page) => page.id !== id);
}

/** Drop a type from its page once the server deleted it. */
export function forgetType(type: BookingType): void {
  const page = pageById(type.pageId);
  if (page) putPage({ ...page, types: page.types.filter((item) => item.id !== type.id) });
}

function setView(filter: BookingFilter, view: BookingsView): void {
  bookings.value = { ...bookings.value, [filter]: view };
}

export function loadBookings(filter: BookingFilter, force = false): Promise<void> {
  const running = bookingLoads.get(filter);
  if (running && !force) return running;
  const before = bookings.value[filter];
  if (before.state !== 'ready') setView(filter, { ...before, state: 'loading' });
  const load = api
    .listBookings(filter)
    .then(
      (reply) => setView(filter, { state: 'ready', list: reply.bookings, error: null }),
      (error: unknown) => {
        const now = bookings.value[filter];
        setView(filter, { ...now, state: now.state === 'ready' ? 'ready' : 'error', error });
      },
    )
    .finally(() => bookingLoads.delete(filter));
  bookingLoads.set(filter, load);
  return load;
}

/** Every list that holds this booking, updated; or kept aside when opened by link. */
export function putBooking(view: BookingHostView): void {
  batch(() => {
    const next = { ...bookings.value };
    let held = false;
    for (const filter of Object.keys(next) as BookingFilter[]) {
      const current = next[filter];
      if (current.list.some((item) => item.id === view.id)) {
        held = true;
        next[filter] = { ...current, list: current.list.map((item) => (item.id === view.id ? view : item)) };
      }
    }
    bookings.value = next;
    if (!held || extraBookings.value.has(view.id)) extraBookings.value = new Map(extraBookings.value).set(view.id, view);
  });
}

/** A booking opened by link (a notification) that no list holds yet. */
export async function openBooking(id: string): Promise<void> {
  if (bookingById(id)) return;
  const errors = new Map(linkErrors.value);
  errors.delete(id);
  linkErrors.value = errors;
  try {
    putBooking(await api.getBooking(id));
  } catch (error) {
    linkErrors.value = new Map(linkErrors.value).set(id, error);
  }
}

export function bookingById(id: string | null | undefined): BookingHostView | null {
  if (!id) return null;
  for (const view of Object.values(bookings.value)) {
    const found = view.list.find((item) => item.id === id);
    if (found) return found;
  }
  return extraBookings.value.get(id) ?? null;
}

/** Whether a booking no longer holds its time: cancelled, or a request the owner declined. */
export function isCalledOff(booking: BookingHostView): boolean {
  return booking.state === 'cancelled' || booking.state === 'declined';
}

/** Upcoming bookings that still need something: confirmed, or waiting for the guest or the owner. */
export function upcomingCount(now = Date.now()): number {
  return bookings.value.upcoming.list.filter((item) => !isCalledOff(item) && Date.parse(item.end) > now).length;
}

/** Requests waiting for the owner to approve or decline, still ahead. */
export function requestCount(now = Date.now()): number {
  return bookings.value.upcoming.list.filter((item) => item.state === 'requested' && Date.parse(item.start) > now).length;
}
