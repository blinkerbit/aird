// Plain words for a task or a list from an end-to-end list, for screens
// outside Lists (the calendar's to-do rows). A sealed value is opened with
// this device's keys for the list's space (list:<id>, fields title and
// item:<id>:text, as Lists seals them); lib/e2ee is loaded only when there
// is something sealed. Plain values come back as they are. A value this
// device can't open comes back as LOCKED_TEXT.
import type * as E2EE from '@lib/e2ee';
import type { TaskItem, TaskListInfo } from './types';

/** What a value this device can't open reads as. */
export const LOCKED_TEXT = '🔒';
const SEALED = /^e2e1\.\d{1,9}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/;
/** How long to wait for this page's keys to start. */
const SETTLE_MS = 8_000;

type Lib = typeof E2EE;

/** A sealed field (`e2e1.<epoch>.<iv>.<ct>`). */
export function isSealedText(value: unknown): value is string {
  return typeof value === 'string' && SEALED.test(value);
}

let loading: Promise<Lib | null> | null = null;

function settled(lib: Lib): Promise<Lib> {
  if (lib.e2ee.state.value !== 'disabled') return Promise.resolve(lib);
  return new Promise((done) => {
    let stop: (() => void) | null = null;
    const finish = () => {
      clearTimeout(timer);
      queueMicrotask(() => stop?.());
      done(lib);
    };
    const timer = setTimeout(finish, SETTLE_MS);
    stop = lib.e2ee.state.subscribe((state) => {
      if (state !== 'disabled') finish();
    });
  });
}

function keys(): Promise<Lib | null> {
  loading ??= import('@lib/e2ee').then(settled, () => {
    loading = null;
    return null;
  });
  return loading;
}

/** Opened values, for the whole tab: sealed text → its words. */
const opened = new Map<string, Promise<string>>();

function open(space: string, field: string, value: string): Promise<string> {
  if (!isSealedText(value)) return Promise.resolve(value);
  let found = opened.get(value);
  if (!found) {
    found = keys().then(async (lib) => {
      if (lib?.e2ee.state.value !== 'on') {
        opened.delete(value);
        return LOCKED_TEXT;
      }
      return lib.openSafe(lib.space(space), field, value);
    });
    opened.set(value, found);
  }
  return found;
}

/** A task's words (opened on an end-to-end list). */
export function openTaskText(task: Pick<TaskItem, 'id' | 'listId' | 'text'>): Promise<string> {
  return open(`list:${task.listId}`, `item:${task.id}:text`, task.text);
}

/** A list's title (opened on an end-to-end list). */
export function openListTitle(list: Pick<TaskListInfo, 'id' | 'title'>): Promise<string> {
  return open(`list:${list.id}`, 'title', list.title);
}

/** Tests: forget what was opened and loaded. */
export function forgetOpened(): void {
  opened.clear();
  loading = null;
}
