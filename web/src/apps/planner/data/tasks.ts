// My tasks from the server (GET /api/next/planner/tasks, every page of it),
// kept current by the person's own topic 'planner:<username>' (its frames say
// which tasks changed; an empty list means anything may have) and refetched
// when the socket comes back. Quick changes (tick, a new day, take, drop) show
// at once and go to POST /api/next/planner/tasks/<id>; a refusal puts the task
// back and says why. Titles and tags on end-to-end lists are opened as Lists
// opens them.
import { signal } from '@preact/signals';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { getEngine, isEngineError } from '@engine';
import { chatSocket } from '@lib/legacy/chat/socket';
import { changeTask, fetchTasks } from '@shell/parts/planner';
import type { TaskChange, TaskItem, TaskListInfo, TaskScope } from '@lib/planner/types';
import { localTimeZone } from '@lib/time';
import { t } from '@shell';
import { openedValues, openLine, openList, PLANNER_ACCOUNT, plannerRefusal } from '../lists-bridge';
import type { MyTask } from './group';

const PAGE = 500;
/** Pages read at most (2500 tasks). */
const MAX_PAGES = 5;
const REFETCH_MS = 400;

export interface MyTasksState {
  readonly tasks: readonly MyTask[];
  readonly lists: Readonly<Record<string, TaskListInfo>>;
  readonly status: 'loading' | 'ready' | 'error';
  readonly reload: () => void;
  /** Change a task now; resolves once the server has it (rejects when it refused). */
  /** Answers the task as the server has it now (a repeating task ticked comes back open, on its next date). */
  readonly change: (task: MyTask, change: TaskChange, shown: Partial<TaskItem>) => Promise<TaskItem>;
  /** Tasks being sent. */
  readonly busy: ReadonlySet<string>;
}

/** Why the server refused a quick change, in words. */
export function changeRefusal(error: unknown): string {
  const said = plannerRefusal(error);
  if (said) return said;
  if (isEngineError(error)) {
    if (error.code === 'offline') return t('planner.error.offline');
    if (error.status === 403) return t('planner.error.notAllowed');
    if (error.status === 404) return t('planner.error.gone');
    if (error.status === 422) return t('planner.error.refused');
  }
  return t('planner.error.save');
}

/** A task with its words and tags opened (an end-to-end list's), and its list's title opened. */
function opened(item: TaskItem, lists: Readonly<Record<string, TaskListInfo>>): MyTask {
  const info = lists[item.listId] ?? null;
  const list = info ? openList({ ...info }) : null;
  const open = openLine({ ...item }, item.listId, list?.title ?? '');
  return { ...item, text: open.text, labels: open.labels, notes: open.notes, list };
}

/** Bumped by tests and by changes made elsewhere on this page (the add box): My tasks reads again. */
export const tasksChanged = signal(0);

/** Follow 'planner:<me>' (the engine subscribes it for the Lists source's '~planner:<me>' account). */
function useFollow(me: string, onChange: () => void): void {
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    if (!me) return;
    const topic = `planner:${me}`;
    let follow: { close(): void } | null = null;
    try {
      follow = getEngine().watch({ source: 'lists', account: `${PLANNER_ACCOUNT}${me}`, type: 'PlannerTask' }, []);
    } catch {
      follow = null;
    }
    let lost = false;
    const off = chatSocket().subscribe((frame) => {
      if (frame.type === 'chat_ws_close') lost = true;
      else if (frame.type === 'chat_ws_open') {
        if (lost) latest.current();
        lost = false;
      } else if (frame.type === 'live_state' && frame['topic'] === topic) latest.current();
    });
    return () => {
      off();
      try {
        follow?.close();
      } catch {
        // The engine stopped first (signing out).
      }
    };
  }, [me]);
}

export function useMyTasks(scope: TaskScope, includeDone: boolean, me: string): MyTasksState {
  const [items, setItems] = useState<readonly TaskItem[]>([]);
  const [lists, setLists] = useState<Readonly<Record<string, TaskListInfo>>>({});
  const [status, setStatus] = useState<MyTasksState['status']>('loading');
  const [round, setRound] = useState(0);
  const [local, setLocal] = useState<ReadonlyMap<string, Partial<TaskItem>>>(new Map());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const soon = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setRound((count) => count + 1), REFETCH_MS);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useFollow(me, soon);
  const bumped = tasksChanged.value;

  useEffect(() => {
    const stop = new AbortController();
    void (async () => {
      try {
        const found: TaskItem[] = [];
        const known: Record<string, TaskListInfo> = {};
        let cursor: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
          const reply = await fetchTasks({ scope, includeDone, zone: localTimeZone(), limit: PAGE, ...(cursor ? { cursor } : {}) }, stop.signal);
          found.push(...reply.items);
          Object.assign(known, reply.lists);
          cursor = reply.cursor;
          if (!cursor) break;
        }
        if (stop.signal.aborted) return;
        setItems(found);
        setLists(known);
        setStatus('ready');
      } catch (error) {
        if (stop.signal.aborted || (isEngineError(error) && error.code === 'aborted')) return;
        setStatus((current) => (current === 'ready' ? current : 'error'));
      }
    })();
    return () => stop.abort();
  }, [scope, includeDone, round, bumped]);

  // An end-to-end list's words open a moment after they are first asked for (Lists' queue): work
  // them out again when more have opened, or the rows keep the blank they had while opening.
  const openedNow = openedValues();
  const tasks = useMemo(() => items.map((item) => opened({ ...item, ...local.get(item.id) }, lists)), [items, lists, local, openedNow]);
  const busy = useMemo(() => new Set(local.keys()), [local]);

  const change = async (task: MyTask, quick: TaskChange, shown: Partial<TaskItem>) => {
    setLocal((current) => new Map(current).set(task.id, { ...current.get(task.id), ...shown }));
    const drop = () =>
      setLocal((current) => {
        const next = new Map(current);
        next.delete(task.id);
        return next;
      });
    try {
      const saved = await changeTask(task.id, quick);
      setItems((current) => current.map((item) => (item.id === task.id ? { ...item, ...saved, listId: item.listId } : item)));
      drop();
      return saved;
    } catch (error) {
      drop();
      throw error;
    }
  };

  return { tasks, lists, status, reload: () => setRound((count) => count + 1), change, busy };
}
