// "Someone is replying": in shared mailboxes, the composer announces a reply
// in progress on the account's live topic, and the reader shows others' ones,
// so two people don't answer the same message.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import type { LivePresence, PersonRef } from '@contracts/wire.generated';

export interface Replier {
  readonly user: PersonRef;
  readonly at: number;
}

/** "account\nemailId" → people replying now (not me). */
export const replying = signal<ReadonlyMap<string, readonly Replier[]>>(new Map());

const STALE_MS = 75_000;
const BEAT_MS = 30_000;
let stop: (() => void) | null = null;
let me = '';

function key(account: string, id: string): string {
  return `${account}\n${id}`;
}

function prune(now = Date.now()): void {
  const next = new Map<string, readonly Replier[]>();
  for (const [item, people] of replying.value) {
    const live = people.filter((person) => now - person.at < STALE_MS);
    if (live.length) next.set(item, live);
  }
  replying.value = next;
}

function onFrame(frame: LivePresence): void {
  if (!frame.topic.startsWith('mail:') || frame.ref?.kind !== 'mail.email') return;
  if (frame.user.username && frame.user.username === me) return;
  const item = key(frame.ref.accountId ?? frame.topic.slice(5), frame.ref.id);
  const others = (replying.value.get(item) ?? []).filter((person) => person.user.username !== frame.user.username);
  const next = new Map(replying.value);
  if (frame.state === 'replying') next.set(item, [...others, { user: frame.user, at: frame.at || Date.now() }]);
  else if (others.length) next.set(item, others);
  else next.delete(item);
  replying.value = next;
}

/** Listen on the shared accounts' topics (call again when they change). */
export function watchPresence(accounts: readonly string[], username: string): void {
  me = username;
  const engine = getEngine();
  engine.presenceTopics(accounts.map((account) => `mail:${account}`));
  if (!stop) {
    const off = engine.onPresence(onFrame);
    const timer = setInterval(() => prune(), BEAT_MS);
    stop = () => {
      off();
      clearInterval(timer);
    };
  }
}

let holders = 0;

/**
 * A Mail screen keeps presence on while it is open; the last one to close
 * stops it (two Mail tiles can be open). Returns the release.
 */
export function holdPresence(): () => void {
  holders += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders = Math.max(0, holders - 1);
    if (!holders) stopPresence();
  };
}

export function stopPresence(): void {
  stop?.();
  stop = null;
  replying.value = new Map();
}

/** Tell others I'm replying to this message (until the returned function runs). */
export function announceReply(account: string, emailId: string): () => void {
  const engine = getEngine();
  const ref = { kind: 'mail.email' as const, id: emailId, accountId: account };
  const send = (state: 'replying' | 'idle') => engine.sendPresence({ type: 'live_presence', topic: `mail:${account}`, state, ref });
  send('replying');
  const timer = setInterval(() => send('replying'), BEAT_MS);
  return () => {
    clearInterval(timer);
    send('idle');
  };
}

export function repliersOf(account: string, emailId: string): readonly Replier[] {
  return replying.value.get(key(account, emailId)) ?? [];
}
