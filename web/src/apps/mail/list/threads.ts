// Conversations seen in the list: while rows are on screen, their threads and
// the messages in them stay loaded, so a row can show "Ana, Ravi (3)" and open
// in place. The engine keeps them current; scrolling away lets them go.
import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import { getEngine, type LiveWatch } from '@engine';
import { MEMBER_PROPS } from '../data/props';
import { whereOf, type Email, type Thread } from '../data/types';

/** Bumped when threads or their messages arrive, so the list can rebuild. */
export const threadsVersion = signal(0);

const SETTLE_MS = 120;

function readEmail(account: string, id: string): Email | null | undefined {
  return getEngine().record<Email>(whereOf(account, 'Email'), id).peek();
}

export function readThread(account: string, id: string | undefined): Thread | null | undefined {
  return id ? getEngine().record<Thread>(whereOf(account, 'Thread'), id).peek() : undefined;
}

/** Member ids of the conversation a listed message belongs to (oldest first), or just the message. */
export function membersOf(account: string, emailId: string): readonly string[] {
  const thread = readThread(account, readEmail(account, emailId)?.threadId);
  return thread?.emailIds?.length ? thread.emailIds : [emailId];
}

function waitReady(watch: LiveWatch): Promise<void> {
  return new Promise((resolve) => {
    let stop: (() => void) | null = null;
    stop = watch.state.subscribe((state) => {
      if (state.status === 'loading') return;
      stop?.();
      resolve();
    });
    if (watch.state.peek().status !== 'loading') stop();
  });
}

/**
 * Keep the threads (and their messages) of the rows on screen loaded.
 * `visible` is "account\nid" keys; a new set replaces the old once loaded, so
 * rows never flash empty while scrolling.
 */
export function useVisibleThreads(visible: readonly string[], enabled: boolean): void {
  const held = useRef<LiveWatch[]>([]);
  const key = enabled ? visible.join('|') : '';
  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        const engine = getEngine();
        const byAccount = new Map<string, Set<string>>();
        for (const item of visible) {
          const at = item.indexOf('\n');
          const account = item.slice(0, at);
          const threadId = readEmail(account, item.slice(at + 1))?.threadId;
          if (!threadId) continue;
          byAccount.set(account, (byAccount.get(account) ?? new Set()).add(threadId));
        }
        const next: LiveWatch[] = [];
        for (const [account, threads] of byAccount) {
          const watch = engine.watch(whereOf(account, 'Thread'), [...threads], ['emailIds']);
          next.push(watch);
          await waitReady(watch);
          if (cancelled) break;
          const members = [...threads].flatMap((id) => {
            const ids = readThread(account, id)?.emailIds ?? [];
            return ids.length > 1 ? ids : [];
          });
          if (members.length) {
            const memberWatch = engine.watch(whereOf(account, 'Email'), members, MEMBER_PROPS);
            next.push(memberWatch);
            await waitReady(memberWatch);
          }
        }
        const old = held.current;
        held.current = next;
        old.forEach((watch) => watch.close());
        if (cancelled) return;
        threadsVersion.value += 1;
      })();
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);
  useEffect(() => () => held.current.forEach((watch) => watch.close()), []);
}
