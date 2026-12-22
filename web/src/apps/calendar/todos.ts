// The calendar's to-dos (Planner flag): the person's tasks with a due day in
// the days on screen, from /api/next/planner/tasks?scope=calendar (overdue
// open ones always come too). They are fetched again when the range changes,
// when the server says a task changed (topic planner:<username>), when the
// socket comes back and when the tab is shown again. Ticking and moving show at
// once and go out as quick changes; a refusal puts the to-do back.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { actionContext, ensureAction } from '@actions';
import { getEngine, isEngineError } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { chatSocket } from '@lib/legacy/chat/socket';
import { changeTask, fetchTasks } from '@shell/parts/planner';
import { LOCKED_TEXT, openTaskText } from '@lib/planner/sealed';
import type { TaskChange, TaskItem, TaskListInfo } from '@lib/planner/types';
import { toISODate } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { moveChange, todosByDay, todosOf, withChange } from './model/todos';
import type { Todo } from './model/todos';
import { PLANNER_TOPIC, TODO_TYPE } from './source';

export const TODOS_SETTING = 'calendar.todos';
/** Pages fetched for one range at most (500 tasks each). */
const MAX_PAGES = 4;
const PAGE = 500;
const LIVE_DEBOUNCE_MS = 400;

export type TodoStatus = 'idle' | 'loading' | 'ready' | 'error';

/** What the views use: the to-dos, their days, and what can be done to one. */
export interface TodoCtx {
  readonly list: readonly Todo[];
  readonly byDay: ReadonlyMap<string, readonly Todo[]>;
  readonly status: TodoStatus;
  /** Keys of to-dos with a change on its way (they show as busy). */
  readonly busy: ReadonlySet<string>;
  tick(todo: Todo): Promise<void>;
  moveTo(todo: Todo, day: PlainDate): Promise<void>;
  refresh(): void;
}

interface Page {
  readonly items: readonly TaskItem[];
  readonly lists: Readonly<Record<string, TaskListInfo>>;
}

const EMPTY: Page = { items: [], lists: {} };

async function fetchAll(from: string, to: string, zone: string, signal: AbortSignal): Promise<Page> {
  const items: TaskItem[] = [];
  const lists: Record<string, TaskListInfo> = {};
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const reply = await fetchTasks({ scope: 'calendar', from, to, zone, includeDone: true, limit: PAGE, ...(cursor ? { cursor } : {}) }, signal);
    if (Array.isArray(reply.items)) items.push(...(reply.items as readonly TaskItem[]));
    Object.assign(lists, reply.lists ?? {});
    if (!reply.cursor) break;
    cursor = reply.cursor;
  }
  return { items, lists };
}

/**
 * Calls `onChange` (debounced) for each frame on planner:<username>, and after
 * the socket comes back from a drop (frames may have been missed). The empty
 * watch makes the engine follow that topic (./source.ts).
 */
export function followPlanner(username: string, onChange: () => void, delayMs = LIVE_DEBOUNCE_MS): () => void {
  const topic = `${PLANNER_TOPIC}:${username}`;
  try {
    getEngine().watch({ source: 'calendar', account: username, type: TODO_TYPE }, []).close();
  } catch {
    // No engine on this page (yet): nothing to subscribe through.
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lost = false;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      onChange();
    }, delayMs);
  };
  const stop = chatSocket().subscribe((frame) => {
    if (frame.type === 'chat_ws_close') {
      lost = true;
      return;
    }
    if (frame.type === 'chat_ws_open') {
      if (lost) soon();
      lost = false;
      return;
    }
    if (frame['topic'] === topic) soon();
  });
  return () => {
    stop();
    clearTimeout(timer);
  };
}

export interface TodoInput {
  readonly on: boolean;
  readonly username: string;
  readonly from: PlainDate;
  readonly to: PlainDate;
  readonly zone: string;
  readonly today: PlainDate;
  readonly now: number;
  /** Task id → title, from the person's own calendar copies (for sealed titles). */
  readonly titles: ReadonlyMap<string, string>;
}

function failure(error: unknown): string {
  if (!isEngineError(error)) return t('calendar.todo.failed');
  if (error.code === 'offline') return t('calendar.todo.offline');
  if (error.status === 403 || error.code === 'forbidden') return t('calendar.todo.notAllowed');
  return t('calendar.todo.failed');
}

/** The to-dos for the days on screen; null while the Planner or the switch is off. */
export function useTodos(input: TodoInput): TodoCtx | null {
  const { on, username, zone } = input;
  const from = toISODate(input.from);
  const to = toISODate(input.to);
  const [page, setPage] = useState<Page>(EMPTY);
  const [status, setStatus] = useState<TodoStatus>('idle');
  // Changes on their way: the task as it should show meanwhile.
  const [local, setLocal] = useState<ReadonlyMap<string, TaskItem>>(new Map());
  const [tick, setTick] = useState(0);
  const latest = useRef(page);
  latest.current = page;

  useEffect(() => {
    if (!on || !username) return undefined;
    const stop = followPlanner(username, () => setTick((n) => n + 1));
    const wake = () => {
      if (document.visibilityState === 'visible') setTick((n) => n + 1);
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', wake);
    };
  }, [on, username]);

  useEffect(() => {
    if (!on) {
      setPage(EMPTY);
      setStatus('idle');
      return undefined;
    }
    const abort = new AbortController();
    setStatus((now) => (now === 'ready' ? 'ready' : 'loading'));
    fetchAll(from, to, zone, abort.signal).then(
      (next) => {
        if (abort.signal.aborted) return;
        setPage(next);
        setStatus('ready');
      },
      () => {
        if (!abort.signal.aborted) setStatus('error');
      },
    );
    return () => abort.abort();
  }, [on, from, to, zone, tick]);

  const items = useMemo(() => (local.size ? page.items.map((item) => local.get(item.id) ?? item) : page.items), [page, local]);
  // Sealed words no calendar copy names (the list hides its titles from calendars, or the move to
  // end-to-end left its entries saying "Aird task") are opened with this device's keys.
  const [openedWords, setOpenedWords] = useState<ReadonlyMap<string, string>>(new Map());
  const asked = useRef(new Set<string>());
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const titles = useMemo(() => {
    if (!openedWords.size) return input.titles;
    const out = new Map<string, string>();
    for (const item of items) {
      const words = openedWords.get(item.text);
      if (words) out.set(item.id, words);
    }
    for (const [id, title] of input.titles) out.set(id, title);
    return out;
  }, [items, openedWords, input.titles]);
  const list = useMemo(
    () => todosOf(items, page.lists, { zone, today: input.today, now: input.now, titles, sealedTitle: t('calendar.todo.sealed') }),
    [items, page.lists, zone, input.today.year, input.today.month, input.today.day, Math.floor(input.now / 60_000), titles],
  );
  useEffect(() => {
    const wanted = list.filter((todo) => todo.sealed && !asked.current.has(todo.item.text));
    if (!wanted.length) return;
    for (const todo of wanted) asked.current.add(todo.item.text);
    void Promise.all(
      wanted.map((todo) =>
        openTaskText(todo.item).then(
          (text) => [todo.item.text, text.split('\n', 1)[0]?.trim() ?? ''] as const,
          () => [todo.item.text, ''] as const,
        ),
      ),
    ).then((pairs) => {
      const found = pairs.filter(([, words]) => words && words !== LOCKED_TEXT);
      if (!live.current || !found.length) return;
      setOpenedWords((now) => new Map([...now, ...found]));
    });
  }, [list]);
  const byDay = useMemo(() => todosByDay(list), [list]);

  if (!on) return null;

  /** Show `shown` at once, send `change`, then keep the server's answer (or put it back). Undo sends `back`. */
  const send = async (todo: Todo, change: TaskChange, back: TaskChange | null, done: string): Promise<void> => {
    const shown = withChange(todo.item, change);
    setLocal((now) => new Map(now).set(todo.key, shown));
    try {
      const answer = await changeTask(todo.key, change);
      const current = latest.current;
      const merged = answer && typeof answer === 'object' && answer.id === todo.key ? { ...todo.item, ...answer } : shown;
      setPage({ ...current, items: current.items.map((item) => (item.id === todo.key ? merged : item)) });
      const undo = back
        ? () =>
            changeTask(todo.key, back).then(
              () => setTick((n) => n + 1),
              (error: unknown) => {
                toast({ message: failure(error), tone: 'error' });
              },
            )
        : undefined;
      toast({ message: done, tone: 'success', ...(undo ? { undo } : {}) });
    } catch (error) {
      toast({ message: failure(error), tone: 'error' });
      throw error;
    } finally {
      setLocal((now) => {
        const next = new Map(now);
        next.delete(todo.key);
        return next;
      });
    }
  };

  return {
    list,
    byDay,
    status,
    busy: new Set(local.keys()),
    // A repeating task rolls on to its next date when ticked: there is nothing to undo to.
    tick: (todo) => send(todo, { done: !todo.done }, todo.item.repeat ? null : { done: todo.done }, todo.done ? t('calendar.todo.reopened') : t('calendar.todo.ticked')),
    moveTo: (todo, day) => send(todo, moveChange(todo, day, zone), { dueAt: todo.item.dueAt, dueDate: todo.item.dueDate }, t('calendar.todo.moved')),
    refresh: () => setTick((n) => n + 1),
  };
}

/** Opens the task in the Planner (planner.open-task), or in Lists when the Planner isn't there. */
export async function openTask(todo: Pick<Todo, 'key' | 'title'>, go: (url: string) => void): Promise<void> {
  const action = await ensureAction('planner.open-task');
  if (action) {
    await action.run({ ...actionContext.peek(), selection: [{ kind: 'lists.item', id: todo.key, title: todo.title }] });
    return;
  }
  go(`/lists?note=${encodeURIComponent(todo.key)}`);
}

/** Where a task opens, as a full link (for a linked event's description). */
export function taskLink(itemId: string): string {
  const origin = typeof location === 'undefined' ? '' : location.origin;
  return `${origin}/lists?note=${encodeURIComponent(itemId)}`;
}
