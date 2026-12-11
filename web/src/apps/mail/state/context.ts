// What Mail's screen is showing, for the parts that run outside it: actions
// (keyboard shortcuts, the command bar, menus), the composer and the undo
// stack. The screen keeps it current; nothing else writes it.
import { signal } from '@preact/signals';
import { createContext } from 'preact';
import type { EntityRef } from '@contracts/wire.generated';
import type { Selection } from '@kit/list';
import type { MailboxSet } from '../data/mailboxes';
import type { Done, Scope } from '../data/mutate';
import type { MailRoute } from './route';

export interface MailView {
  readonly route: MailRoute;
  /** The account whose folder is shown (combined views: the primary account). */
  readonly account: string;
  /** The folder shown, or null (search, combined views, tags). */
  readonly folder: string | null;
  readonly conversations: boolean;
  /** Listed messages, in order, by account ("account\nid" keys), loaded ones only. */
  readonly listed: readonly string[];
  /** The message open in the reader. */
  readonly open: { readonly account: string; readonly id: string } | null;
  /** The listed folder's role (sent and drafts act differently). */
  readonly role: string | null;
  readonly searching: boolean;
}

export const mailView = signal<MailView | null>(null);

/** False in a background mail tile, so it doesn't overwrite the focused tile's view. */
export const MailLive = createContext(true);

/** The list's selection (ticks and cursor), for keyboard actions such as x and j/k. */
export const listSelection = signal<Selection | null>(null);

/** Folders per account, as the screen last loaded them. */
export const mailboxSets = signal<ReadonlyMap<string, MailboxSet>>(new Map());

export function publishMailboxes(set: MailboxSet): void {
  if (!set.account || mailboxSets.value.get(set.account) === set) return;
  mailboxSets.value = new Map(mailboxSets.value).set(set.account, set);
}

/** "account\nid": a listed message, unique across accounts. */
export const rowKey = (account: string, id: string): string => `${account}\n${id}`;

export function splitKey(key: string): { account: string; id: string } {
  const at = key.indexOf('\n');
  return { account: key.slice(0, at), id: key.slice(at + 1) };
}

/** The refs actions act on, for the shell's action context. */
export function refsFor(keys: readonly string[]): EntityRef[] {
  return keys.map((key) => {
    const { account, id } = splitKey(key);
    return { kind: 'mail.email', id, accountId: account };
  });
}

/** Group the refs actions got by account, as scopes for data/mutate. */
export function scopesFor(refs: readonly EntityRef[], view: MailView | null): Scope[] {
  const byAccount = new Map<string, string[]>();
  for (const ref of refs) {
    if (ref.kind !== 'mail.email' && ref.kind !== 'mail.thread') continue;
    const account = ref.accountId ?? view?.account ?? '';
    if (!account) continue;
    byAccount.set(account, [...(byAccount.get(account) ?? []), ref.id]);
  }
  return [...byAccount.entries()].map(([account, ids]) => ({
    account,
    ids,
    conversations: view?.conversations ?? true,
    folder: view && account === view.account ? view.folder : folderForCombined(account, view),
  }));
}

/** In a combined view ("All inboxes"), each account acts from its own folder of that kind. */
function folderForCombined(account: string, view: MailView | null): string | null {
  const kind = view?.route.view?.startsWith('all:') ? view.route.view.slice(4) : null;
  if (!kind) return null;
  const role = kind === 'inboxes' ? 'inbox' : kind;
  return mailboxSets.value.get(account)?.byRole.get(role)?.id ?? null;
}

/** The last changes, newest last, for Ctrl+Z ("walks back the last 10 actions"). */
export const undoStack = signal<readonly { readonly label: string; readonly done: Done }[]>([]);

export function remember(label: string, done: Done): void {
  if (!done.count) return;
  undoStack.value = [...undoStack.value.slice(-9), { label, done }];
  // A deletion for good can't come back once it has been sent: it leaves the history then.
  if (done.until !== undefined) setTimeout(() => forget(done), Math.max(0, done.until - Date.now()));
}

/** Entries Undo can still reverse (timers may run late in a background tab). */
const undoable = (now: number) => undoStack.value.filter((item) => item.done.until === undefined || item.done.until > now);

/** Drop an entry that was undone another way (the toast's Undo). */
export function forget(done: Done): void {
  undoStack.value = undoStack.value.filter((item) => item.done !== done);
}

export function takeLast(now = Date.now()): { readonly label: string; readonly done: Done } | null {
  const live = undoable(now);
  const last = live.at(-1) ?? null;
  undoStack.value = last ? live.slice(0, -1) : live;
  return last;
}
