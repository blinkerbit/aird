// A repeating task ticked in a list: the server moves it to its next date and
// opens it again (docs/planner-api.md §3). When that comes back, a toast says
// when, instead of the box just unticking.
import { useEffect } from 'preact/hooks';
import { toast } from '@kit/toast';
import { nextDueText } from '@lib/planner/next';
import { t } from '@shell';
import type { ItemRecord } from '../../data/model';

/** How long a tick waits for the server's next date before it is forgotten (a refusal never moves it). */
export const WAIT_MS = 20_000;
const waiting = new Map<string, { readonly before: string | null; readonly until: number }>();

/** A repeating task is being ticked done: say where it went once the server has moved it. */
export function expectNext(item: ItemRecord, now = Date.now()): void {
  if (item.kind !== 'checkbox' || item.done || !item.repeat) return;
  waiting.set(item.id, { before: item.dueAt, until: now + WAIT_MS });
}

/** Tests: forget the ticks waited on. */
export function forgetTicks(): void {
  waiting.clear();
}

/** The toast, when a ticked repeating task comes back open on another date. */
export function useNextToast(items: readonly ItemRecord[]): void {
  useEffect(() => {
    if (!waiting.size) return;
    const now = Date.now();
    for (const item of items) {
      const wait = waiting.get(item.id);
      if (!wait) continue;
      if (now > wait.until) {
        waiting.delete(item.id);
      } else if (!item.done && item.dueAt !== wait.before) {
        waiting.delete(item.id);
        toast({ message: t('lists.change.repeatNext', { when: nextDueText(item) }), tone: 'success' });
      }
    }
  }, [items]);
}
