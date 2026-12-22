// "Who changed what" while a list is open: its activity (fetched on opening,
// and again on each live change), the live washes of rows other people just
// changed, and telling the server you have looked ("seen").
//
// * The marks and removed items stay as fetched when the list opened, so
//   seeing them doesn't yank them away mid-read. Later fetches only bring the
//   history and the people named in it.
// * Seen goes out about a second after the list is on screen with the window
//   focused, about a second after a live change by someone else, and on
//   leaving the list (focused). Never while the window has no focus; the
//   first one waits for the first fetch, so it can't wipe the marks first.
import type { RefObject } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isEngineError } from '@engine';
import type { Activity } from '../../data/activity';
import { activity, markSeen, seenHere } from '../../data/activity';
import { isListChange, onLive } from '../../data/live';
import { isMe } from '../../data/who';

export const SEEN_DELAY_MS = 1000;
/** A live change: one wash of the changer's colour, then their name beside the avatar until NAME_MS. */
export const WASH_MS = 1200;
export const NAME_MS = 3000;
/** Live frames often come in bursts (typing, several items): fetch once after them. */
const REFETCH_MS = 250;
/** The "since you last looked" line folds this long after every change was on screen. */
export const FOLD_MS = 3000;

export interface LiveMark {
  readonly by: string;
  /** The wash is running (it goes after WASH_MS; the name stays until NAME_MS). */
  readonly washing: boolean;
  /** Alternates, so a new wash on the same row starts over. */
  readonly turn: 'a' | 'b';
  readonly seq: number;
}

export interface WhoState {
  /** As fetched when the list opened: null until then, and when the server can't say. */
  readonly opened: Activity | null;
  /** The newest fetch (history and people). */
  readonly latest: Activity | null;
  /** The last fetch failed (the server can't say, or it is unreachable). */
  readonly failed: boolean;
  /** Fetch again (the Activity panel's Retry). */
  readonly reload: () => void;
  /** Mark as seen was pressed: rows look normal again. */
  readonly calm: boolean;
  /** Rows showing a live change now, by item id. */
  readonly live: ReadonlyMap<string, LiveMark>;
  /** Rows whose live change was shown: they look normal now. */
  readonly settled: ReadonlySet<string>;
  /** Mark as seen: tell the server now, and calm the rows. */
  readonly markSeenNow: () => Promise<void>;
  /** Wash rows in someone's colour (the Activity panel's jump); `settle` also ends their marks. */
  readonly wash: (ids: readonly string[], by: string, settle: boolean) => void;
}

function focused(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState !== 'hidden' && document.hasFocus();
}

const report = (listId: string) => (reply: { readonly total: number | null }) => seenHere(listId, reply.total);

interface Seen {
  /** Send seen about a second from now (or once the window has focus again). */
  readonly soon: () => void;
  readonly now: () => Promise<void>;
}

/** Seen for one open list; `ready` once the first activity fetch is done. */
export function useSeen(listId: string, ready: boolean): Seen {
  const wanted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const readyNow = useRef(ready);
  readyNow.current = ready;

  const seen = useMemo<Seen & { readonly send: () => void; readonly pause: () => void }>(() => {
    const send = () => {
      timer.current = undefined;
      if (!focused()) {
        wanted.current = true;
        return;
      }
      wanted.current = false;
      markSeen(listId).then(report(listId), () => undefined);
    };
    return {
      send,
      soon: () => {
        wanted.current = true;
        if (!readyNow.current || !focused()) return;
        clearTimeout(timer.current);
        timer.current = setTimeout(send, SEEN_DELAY_MS);
      },
      pause: () => {
        if (timer.current === undefined) return;
        clearTimeout(timer.current);
        timer.current = undefined;
        wanted.current = true;
      },
      now: async () => {
        clearTimeout(timer.current);
        timer.current = undefined;
        wanted.current = false;
        report(listId)(await markSeen(listId));
      },
    };
  }, [listId]);

  useEffect(() => {
    if (ready && wanted.current) seen.soon();
  }, [ready, seen]);

  useEffect(() => {
    const regain = () => {
      if (wanted.current) seen.soon();
    };
    const lose = () => {
      if (!focused()) seen.pause();
    };
    const visibility = () => (document.visibilityState === 'hidden' ? lose() : regain());
    window.addEventListener('focus', regain);
    window.addEventListener('blur', lose);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('focus', regain);
      window.removeEventListener('blur', lose);
      document.removeEventListener('visibilitychange', visibility);
      clearTimeout(timer.current);
      // Leaving the list counts as having looked, if you were looking.
      if (readyNow.current && focused()) markSeen(listId).then(report(listId), () => undefined);
    };
  }, [seen]);

  return seen;
}

/** New entries by someone else, by person (item ids in the order they came). */
function newByOthers(found: Activity, known: ReadonlySet<string>, me: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const entry of found.entries) {
    if (known.has(entry.id) || isMe(entry.by, me) || !entry.itemId) continue;
    const ids = out.get(entry.by) ?? [];
    if (!ids.includes(entry.itemId)) ids.push(entry.itemId);
    out.set(entry.by, ids);
  }
  return out;
}

export function useWho(listId: string, me: string): WhoState {
  const [opened, setOpened] = useState<Activity | null>(null);
  const [latest, setLatest] = useState<Activity | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [calm, setCalm] = useState(false);
  const reload = useRef<() => void>(() => undefined);
  const [live, setLive] = useState<ReadonlyMap<string, LiveMark>>(new Map());
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const seq = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const seen = useSeen(listId, ready);

  const later = (run: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      run();
    }, ms);
    timers.current.add(timer);
  };
  useEffect(
    () => () => {
      for (const timer of timers.current) clearTimeout(timer);
      timers.current.clear();
    },
    [],
  );

  const wash = (ids: readonly string[], by: string, settle: boolean) => {
    if (!ids.length) return;
    seq.current += 1;
    const mine = seq.current;
    setLive((current) => {
      const next = new Map(current);
      for (const id of ids) next.set(id, { by, washing: true, turn: current.get(id)?.turn === 'a' ? 'b' : 'a', seq: mine });
      return next;
    });
    const end = (washing: boolean) =>
      setLive((current) => {
        const next = new Map(current);
        for (const id of ids) {
          const shown = next.get(id);
          if (shown?.seq !== mine) continue;
          if (washing) next.set(id, { ...shown, washing: false });
          else next.delete(id);
        }
        return next;
      });
    later(() => end(true), WASH_MS);
    later(() => {
      end(false);
      if (settle) setSettled((current) => new Set([...current, ...ids]));
    }, NAME_MS);
  };
  const washNow = useRef(wash);
  washNow.current = wash;

  useEffect(() => {
    let alive = true;
    let first = true;
    let known: ReadonlySet<string> = new Set();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking: AbortController | null = null;
    const load = () => {
      asking?.abort();
      const controller = new AbortController();
      asking = controller;
      activity(listId, controller.signal).then(
        (found) => {
          if (!alive || controller.signal.aborted) return;
          if (first) {
            first = false;
            setOpened(found);
          } else {
            for (const [by, ids] of newByOthers(found, known, me)) washNow.current(ids, by, true);
          }
          known = new Set(found.entries.map((entry) => entry.id));
          setLatest(found);
          setFailed(false);
          setReady(true);
        },
        (error: unknown) => {
          if (!alive || controller.signal.aborted || (isEngineError(error) && error.code === 'aborted')) return;
          // No activity here (an older server, the feature off): the list works as before.
          setFailed(true);
          setReady(true);
        },
      );
    };
    reload.current = load;
    load();
    const off = onLive((event) => {
      if (event !== 'reconnected') {
        if (!isListChange(event, listId)) return;
        // Your own change (when the frame says who): nothing new to show or to see.
        if (event.by?.length && event.by.every((name) => isMe(name, me))) return;
        seen.soon();
      }
      clearTimeout(timer);
      timer = setTimeout(load, REFETCH_MS);
    });
    return () => {
      alive = false;
      off();
      clearTimeout(timer);
      asking?.abort();
    };
  }, [listId, me]);

  return {
    opened,
    latest,
    failed,
    reload: () => reload.current(),
    calm,
    live,
    settled,
    markSeenNow: async () => {
      setCalm(true);
      await seen.now();
    },
    wash,
  };
}

/**
 * Call `onAll` FOLD_MS after every element in `box` marked [data-change] or
 * [data-ghost] has been on screen (while `active`). Elements are known by
 * their data-id / data-ghost, so rows drawn again keep having been seen;
 * `key` changes when the marked rows on screen may have.
 */
export function usePassed(box: RefObject<HTMLElement | null>, active: boolean, key: string, onAll: () => void): void {
  const passed = useRef(new Set<string>());
  const done = useRef(onAll);
  done.current = onAll;
  useEffect(() => {
    const root = box.current;
    if (!active || !root || typeof IntersectionObserver === 'undefined') return;
    const idOf = (element: Element) => element.getAttribute('data-ghost') ?? element.getAttribute('data-id') ?? '';
    const marked = [...root.querySelectorAll('[data-change], [data-ghost]')].filter((element) => idOf(element));
    if (!marked.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (timer === undefined && marked.every((element) => passed.current.has(idOf(element)))) timer = setTimeout(() => done.current(), FOLD_MS);
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        passed.current.add(idOf(entry.target));
        observer.unobserve(entry.target);
      }
      check();
    });
    for (const element of marked) if (!passed.current.has(idOf(element))) observer.observe(element);
    check();
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [active, key]);
}

/** A row and where it was on screen, to keep the reader's place across a change of what shows. */
export interface Place {
  readonly id: string;
  readonly top: number;
}

function scroller(element: HTMLElement | null): HTMLElement | null {
  for (let at = element?.parentElement ?? null; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === 'auto' || overflowY === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return null;
}

/** The first line at least partly on screen in `box`. */
export function placeIn(box: HTMLElement | null): Place | null {
  if (!box) return null;
  const view = scroller(box);
  const top = view ? view.getBoundingClientRect().top : 0;
  for (const row of box.querySelectorAll<HTMLElement>('.lists-item[data-id]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top) return { id: row.dataset['id'] ?? '', top: rect.top };
  }
  return null;
}

/** Scroll so the line of `place` is where it was. */
export function keepPlace(box: HTMLElement | null, place: Place | null): void {
  if (!box || !place?.id) return;
  const row = box.querySelector<HTMLElement>(`.lists-item[data-id="${CSS.escape(place.id)}"]`);
  if (!row) return;
  const moved = row.getBoundingClientRect().top - place.top;
  if (!moved) return;
  const view = scroller(box);
  if (view) view.scrollTop += moved;
  else window.scrollBy(0, moved);
}
