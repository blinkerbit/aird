// State for the Meet screens: who is signed in, the clock, the list of
// meetings and the open one. Each load ignores answers that arrive after a
// newer load started or the screen went away, and live updates reload.
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useMe } from '@shell';
import type { Meeting, MeetingDetail } from '../data/api';
import { getMeeting, getMeetingBySlug, listMeetings } from '../data/api';
import { onMeetChange } from '../data/live';

/** The signed-in username ('' while unknown). */
export function useMeName(): string {
  const who = useMe();
  if (who?.user.username) return who.user.username;
  const fromPage = (globalThis as { __AIRD_CHAT_USER__?: unknown }).__AIRD_CHAT_USER__;
  return typeof fromPage === 'string' ? fromPage : '';
}

/** Now, updated every `everyMs`, so "about 3 h left" and Live badges stay true. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

const LIVE_DELAY_MS = 250;

/** Runs `reload` once a burst of live changes that `wanted` accepts has settled. */
function useLiveReload(reload: () => unknown, wanted: (change: string) => boolean): void {
  const latest = useRef({ reload, wanted });
  latest.current = { reload, wanted };
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onMeetChange((change) => {
      if (!latest.current.wanted(change)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void latest.current.reload(), LIVE_DELAY_MS);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, []);
}

/** Answers older than the newest request, or for a screen that has gone, are dropped. */
function useLatest(): { start: () => number; current: (ticket: number) => boolean } {
  const ticket = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return {
    start: () => {
      ticket.current += 1;
      return ticket.current;
    },
    current: (mine) => mounted.current && mine === ticket.current,
  };
}

export interface MeetingsState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly items: readonly Meeting[];
  readonly error: unknown;
  /** A reload is running while the last list stays on screen. */
  readonly refreshing: boolean;
  readonly reload: () => Promise<void>;
}

export function useMeetings(): MeetingsState {
  const [state, setState] = useState<Omit<MeetingsState, 'reload'>>({ status: 'loading', items: [], error: null, refreshing: false });
  const latest = useLatest();
  const reload = useCallback(async () => {
    const mine = latest.start();
    setState((now) => ({ ...now, refreshing: now.status !== 'loading' }));
    try {
      const items = await listMeetings();
      if (latest.current(mine)) setState({ status: 'ready', items, error: null, refreshing: false });
    } catch (error) {
      if (latest.current(mine)) setState((now) => ({ status: 'error', items: now.items, error, refreshing: false }));
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  useLiveReload(reload, () => true);
  return { ...state, reload };
}

export interface MeetingState {
  readonly status: 'loading' | 'ready' | 'error';
  readonly meeting: MeetingDetail | null;
  readonly error: unknown;
  readonly reload: () => Promise<void>;
  /** Show this version (after an edit) without asking the server again. */
  readonly replace: (meeting: MeetingDetail) => void;
}

function useMeetingFrom(key: string, load: (key: string) => Promise<MeetingDetail>, mine: (change: string) => boolean): MeetingState {
  const [state, setState] = useState<Pick<MeetingState, 'status' | 'meeting' | 'error'>>({ status: 'loading', meeting: null, error: null });
  const latest = useLatest();
  const reload = useCallback(async () => {
    const turn = latest.start();
    try {
      const meeting = await load(key);
      if (latest.current(turn)) setState({ status: 'ready', meeting, error: null });
    } catch (error) {
      if (latest.current(turn)) setState({ status: 'error', meeting: null, error });
    }
  }, [key, load]);
  useEffect(() => {
    setState({ status: 'loading', meeting: null, error: null });
    void reload();
  }, [reload]);
  useLiveReload(reload, mine);
  const replace = useCallback((meeting: MeetingDetail) => {
    latest.start();
    setState({ status: 'ready', meeting, error: null });
  }, []);
  return { ...state, reload, replace };
}

export function useMeeting(id: string): MeetingState {
  return useMeetingFrom(id, getMeeting, (change) => change === '*' || change === id);
}

/** The meeting a /meet/<name> link names. Any change reloads it: its id isn't known before it loads. */
export function useMeetingBySlug(slug: string): MeetingState {
  return useMeetingFrom(slug, getMeetingBySlug, () => true);
}

/** A dialog that starts fresh each time it opens, and keeps its content while it animates away. */
export interface DialogState<T> {
  readonly open: boolean;
  readonly value: T | null;
  /** 0 until the first show(); a new key gives the dialog fresh state. */
  readonly key: number;
  readonly show: (value: T) => void;
  readonly hide: () => void;
}

export function useDialog<T>(): DialogState<T> {
  const [state, setState] = useState<{ open: boolean; value: T | null; key: number }>({ open: false, value: null, key: 0 });
  return {
    ...state,
    show: (value: T) => setState((now) => ({ open: true, value, key: now.key + 1 })),
    hide: () => setState((now) => ({ ...now, open: false })),
  };
}
