// Refreshing the list from outside it (F5, the command bar, pulling down): the
// list on screen says how it refreshes, and the action asks it to.
import type { LiveQuery } from '@engine';

let current: (() => Promise<void>) | null = null;

/** The list on screen registers how it refreshes; the returned function unregisters it. */
export function onRefresh(refresh: () => Promise<void>): () => void {
  current = refresh;
  return () => {
    if (current === refresh) current = null;
  };
}

/** Refresh the list on screen; false when there is none. */
export async function refreshList(): Promise<boolean> {
  if (!current) return false;
  await current();
  return true;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Ask the server again for every query (and folder counts), and settle once the answers are in (10 s at most). */
export async function refreshAll(queries: readonly LiveQuery[], folders: Iterable<{ readonly refresh: () => void }> = [], wait = 10_000): Promise<void> {
  queries.forEach((query) => query.refresh());
  for (const set of folders) set.refresh();
  const started = Date.now();
  // Long enough for the spinner to say something happened.
  await sleep(400);
  while (Date.now() - started < wait && queries.some((query) => query.view.peek().status === 'loading')) await sleep(150);
}
