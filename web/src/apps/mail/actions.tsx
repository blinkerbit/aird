// Mail's actions: one definition per thing you can do to mail. The toolbar,
// menus, keyboard shortcuts, swipes, the bulk bar and the command bar all use
// these. They act on the shell's selection (mail.email refs with their
// account), one account at a time underneath.
import type { ActionContext, ActionDef, ActionResult } from '@contracts/actions';
import type { EntityRef } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { confirmDialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { getSetting, navigate, t } from '@shell';
import { currentLanguage } from '@lib/i18n';
import { formatInstant } from '@lib/time';
import { mailboxName, type MailboxSet } from './data/mailboxes';
import { applyUpdates, deleteForever, markJunk, messagesFor, moveTo, removeFromFolder, restoreFromTrash, setKeyword, setKeywords, transferTo, type Done, type Scope } from './data/mutate';
import { loadRecords } from './data/load';
import { DETAIL_PROPS } from './data/props';
import { loadBody, textToHtml } from './data/bodies';
import { addSenders, readSenders, removeSenders } from './data/senders';
import { KEYWORD, has, whereOf, type Email } from './data/types';
import { forget, listSelection, mailboxSets, mailView, remember, rowKey, scopesFor, splitKey, takeLast, undoStack, type MailView } from './state/context';
import { go, place, readRoute, routeUrl, type MailRoute } from './state/route';
import { composeValue, type ComposeMode } from './state/compose-route';
import { openComposer, popOutMessage } from './state/windows';
import { actPrefs } from './state/prefs';
import { membersOf } from './list/threads';
import { AccountPicker } from './list/AccountPicker';
import { messageLink } from './list/drag';
import { refreshList } from './list/refresh';
import { calendarAccount } from './reader/calendar';
import { ask } from './pickers/host';
import { FolderPicker } from './pickers/FolderPicker';
import { TagPicker, type TriState } from './pickers/TagPicker';
import { WhenPicker, snoozePresets, type Preset } from './pickers/WhenPicker';
import { SourceDialog } from './pickers/SourceDialog';
import { frameDocOf } from './reader/docs';
import { printMessage } from './reader/tools';
import { cleanHtml } from './reader/sanitize';
import { downloadUrl, startDownload } from './reader/attachments-data';
import { canTranslate, isTranslated, restoreOriginal, translateDocument } from './reader/translate';
import { followUp } from './compose/send';
import { plural } from './i18n';
import type { MailTagDef } from './settings/defs';

// -- Where actions apply -----------------------------------------------------------

const LIST_PATH = /^\/mail\/?$/;
const SNOOZE_BATCH = 100;
const MAX_DOWNLOADS = 20;

const inMail = (ctx: ActionContext): boolean => ctx.section === 'mail';
const onList = (ctx: ActionContext): boolean => inMail(ctx) && LIST_PATH.test(ctx.route);

function refs(ctx: ActionContext): EntityRef[] {
  return ctx.selection.filter((ref) => ref.kind === 'mail.email' && !!ref.accountId);
}

const accountOf = (ref: EntityRef): string => ref.accountId ?? '';
const keyOf = (ref: EntityRef): string => rowKey(accountOf(ref), ref.id);
const anyMail = (ctx: ActionContext): boolean => onList(ctx) && refs(ctx).length > 0;
const oneMail = (ctx: ActionContext): boolean => onList(ctx) && refs(ctx).length === 1;

function oneAccount(ctx: ActionContext): boolean {
  const list = refs(ctx);
  return onList(ctx) && list.length > 0 && list.every((ref) => ref.accountId === list[0]?.accountId);
}

function emailOf(account: string, id: string): Email | null | undefined {
  return getEngine().record<Email>(whereOf(account, 'Email'), id).peek();
}

/** The loaded messages a row stands for (its conversation, when conversations are on). */
function shownEmails(ref: EntityRef): Email[] {
  const account = accountOf(ref);
  const ids = mailView.value?.conversations === false ? [ref.id] : membersOf(account, ref.id);
  return ids.map((id) => emailOf(account, id)).filter((email): email is Email => !!email);
}

function inRole(ref: EntityRef, role: string): boolean {
  const box = mailboxSets.value.get(accountOf(ref))?.byRole.get(role);
  return !!box && has(emailOf(accountOf(ref), ref.id)?.mailboxIds, box.id);
}

const viewRole = (): string | null => mailView.value?.role ?? null;

/** "3 conversations" or "1 message", as the list shows them. */
function what(count: number): string {
  return plural(mailView.value?.conversations === false ? 'mail.noun.message' : 'mail.noun.conversation', count);
}

/** Whether acting moves rows out of what's listed (a folder or a view across inboxes, not a search). */
function leavesView(view: MailView | null): boolean {
  return !!view && !view.searching && (view.folder !== null || !!view.route.view?.startsWith('all:'));
}

function currentRoute(): MailRoute {
  return mailView.value?.route ?? readRoute({});
}

function editing(): boolean {
  const element = document.activeElement;
  return element instanceof HTMLElement && (element.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName));
}

// -- Results -------------------------------------------------------------------------

function combine(dones: readonly (Done | null)[]): Done {
  const list = dones.filter((done): done is Done => !!done);
  // Undo works only while every part still can (deletions for good, once sent, can't come back).
  const until = list.map((done) => done.until).filter((at): at is number => at !== undefined);
  return {
    handles: list.flatMap((done) => done.handles),
    count: list.reduce((sum, done) => sum + done.count, 0),
    undo: async () => {
      for (const done of [...list].reverse()) await done.undo();
    },
    done: Promise.all(list.map((done) => done.done)).then((all) => all.flat()),
    ...(until.length ? { until: Math.min(...until) } : {}),
  };
}

/** After rows leave the list: the reader opens the next one (or closes), and the cursor moves on. */
function moveOn(keys: readonly string[]): void {
  const view = mailView.value;
  if (!view || !keys.length) return;
  const gone = new Set(keys);
  const neighbour = (from: string, prefer: 'next' | 'previous') => {
    const at = view.listed.indexOf(from);
    if (at < 0) return undefined;
    const below = view.listed.slice(at + 1).find((key) => !gone.has(key));
    const above = view.listed
      .slice(0, at)
      .reverse()
      .find((key) => !gone.has(key));
    return prefer === 'next' ? (below ?? above) : (above ?? below);
  };
  const after = actPrefs().after;
  const selection = listSelection.value;
  const active = selection?.active.peek();
  if (selection && active && gone.has(active)) selection.setActive(neighbour(active, after === 'previous' ? 'previous' : 'next') ?? null);
  if (!view.open) return;
  const openKey = rowKey(view.open.account, view.open.id);
  if (!gone.has(openKey)) return;
  const target = after === 'list' ? undefined : neighbour(openKey, after);
  if (!target) {
    go(view.route, { email: null, emailAccount: null, reader: null }, { replace: true });
    return;
  }
  const { account, id } = splitKey(target);
  selection?.only(target);
  go(view.route, { email: id, emailAccount: account === view.account ? null : account }, { replace: true });
}

function finish(label: string, done: Done, message: string, removed: readonly string[] = [], alsoUndo?: () => Promise<void>): ActionResult {
  if (!done.count) return { message: t('mail.done.nothing') };
  done.done.catch(() => undefined); // the outbox shows what failed
  const entry: Done = alsoUndo
    ? {
        ...done,
        undo: async () => {
          await alsoUndo();
          await done.undo();
        },
      }
    : done;
  remember(label, entry);
  moveOn(removed);
  return {
    message,
    undo: async () => {
      forget(entry);
      await entry.undo();
    },
  };
}

// -- Folders the actions need ----------------------------------------------------------

const making = new Map<string, Promise<string>>();

async function createBox(set: MailboxSet, parentId: string | null, name: string, role: string | null): Promise<string> {
  const handle = getEngine().change({
    ...whereOf(set.account, 'Mailbox'),
    create: { folder: { name, parentId, isSubscribed: true, ...(role ? { role } : {}) } },
    label: t('mail.folder.creating', { name }),
  });
  const outcome = await handle.done;
  const id = outcome.created.folder;
  if (!id) throw new Error(t('mail.folder.createFailed', { name }));
  return id;
}

/** A folder by name under a parent, made if missing (with a role when given and the server takes it). */
async function ensureFolder(set: MailboxSet, parentId: string | null, name: string, role: string | null = null): Promise<string> {
  const lower = name.toLowerCase();
  const existing = set.list.find((box) => (box.parentId ?? null) === parentId && (box.name ?? '').toLowerCase() === lower);
  if (existing) return existing.id;
  const key = `${set.account}\n${parentId ?? ''}\n${lower}`;
  let pending = making.get(key);
  if (!pending) {
    pending = role ? createBox(set, parentId, name, role).catch(() => createBox(set, parentId, name, null)) : createBox(set, parentId, name, null);
    making.set(key, pending);
    pending.catch(() => making.delete(key));
  }
  return pending;
}

async function special(set: MailboxSet, role: 'archive' | 'trash' | 'junk' | 'snoozed'): Promise<string> {
  return set.byRole.get(role)?.id ?? ensureFolder(set, null, t(`mail.folder.default.${role}`), role === 'snoozed' ? null : role);
}

function setFor(account: string): MailboxSet {
  const set = mailboxSets.value.get(account);
  if (!set) throw new Error(t('mail.error.foldersLoading'));
  return set;
}

// -- Organising ---------------------------------------------------------------------

async function archive(ctx: ActionContext): Promise<ActionResult> {
  const label = t('mail.action.archive');
  const view = mailView.value;
  const mode = actPrefs().archiveMode;
  const dones: Done[] = [];
  for (const scope of scopesFor(refs(ctx), view)) {
    const set = setFor(scope.account);
    const base = await special(set, 'archive');
    if (mode === 'single') {
      dones.push(await moveTo(scope, base, label, set.byId));
      continue;
    }
    // Archive/2026 or Archive/2026/12, by each conversation's date.
    const groups = new Map<string, string[]>();
    for (const id of scope.ids) {
      const date = new Date(emailOf(scope.account, id)?.receivedAt ?? Date.now());
      const year = String(date.getFullYear());
      const path = mode === 'year' ? year : `${year}/${String(date.getMonth() + 1).padStart(2, '0')}`;
      groups.set(path, [...(groups.get(path) ?? []), id]);
    }
    for (const [path, ids] of groups) {
      let parent = base;
      for (const part of path.split('/')) parent = await ensureFolder(set, parent, part);
      dones.push(await moveTo({ ...scope, ids }, parent, label, set.byId));
    }
  }
  const count = refs(ctx).length;
  return finish(label, combine(dones), t('mail.done.archived', { what: what(count) }), leavesView(view) ? refs(ctx).map(keyOf) : []);
}

async function deleteMail(ctx: ActionContext, single: boolean, always = false): Promise<ActionResult | void> {
  let label = t('mail.action.delete');
  if (single) label = t('mail.action.deleteMessage');
  else if (always) label = t('mail.action.deleteForever');
  const view = mailView.value;
  const list = refs(ctx);
  const count = list.length;
  const scopes: Scope[] = scopesFor(list, view).map((scope) => (single ? { ...scope, conversations: false } : scope));
  const role = viewRole();
  const mode = actPrefs().deleteMode;
  const removed = leavesView(view) || single || always ? list.map(keyOf) : [];
  const forever = always || mode === 'permanent' || role === 'trash' || role === 'junk' || list.every((ref) => inRole(ref, 'trash'));
  if (forever) {
    const ok = await confirmDialog({
      title: t('mail.confirm.deleteForeverTitle'),
      body: plural('mail.confirm.deleteForever', count, { what: what(count) }),
      confirmLabel: t('mail.action.deleteForever'),
      danger: true,
    });
    if (!ok) return undefined;
    const dones = await Promise.all(scopes.map((scope) => deleteForever(scope, label)));
    return finish(label, combine(dones), t('mail.done.deletedForever', { what: what(count) }), removed);
  }
  if (role === 'drafts' || list.every((ref) => has(emailOf(accountOf(ref), ref.id)?.keywords, KEYWORD.draft))) {
    // Drafts are discarded, not kept in Trash; Undo still has a few seconds.
    const dones = await Promise.all(scopes.map((scope) => deleteForever(scope, label)));
    return finish(label, combine(dones), plural('mail.done.draftsDiscarded', count), removed);
  }
  // Deleting several asks first (they can come back from Trash, but a slip of the hand moves a lot).
  if (count > 1) {
    const ok = await confirmDialog({ title: t('mail.confirm.deleteTitle'), body: plural('mail.confirm.delete', count, { what: what(count) }), confirmLabel: t('mail.action.delete'), danger: true });
    if (!ok) return undefined;
  }
  const dones: Done[] = [];
  for (const scope of scopes) {
    const set = setFor(scope.account);
    const trash = await special(set, 'trash');
    // Each message notes the folders it left, so Restore can put it back.
    dones.push(await moveTo(scope, trash, label, set.byId, { remember: true, ...(mode === 'trashRead' ? { keywords: { [KEYWORD.seen]: true } } : {}) }));
  }
  return finish(label, combine(dones), t('mail.done.deleted', { what: what(count) }), removed);
}

/** Put mail in Trash back in the folders it was deleted from (the Inbox when those are gone). */
async function restore(ctx: ActionContext): Promise<ActionResult> {
  const label = t('mail.action.restore');
  const view = mailView.value;
  const dones: Done[] = [];
  for (const scope of scopesFor(refs(ctx), view)) {
    const set = setFor(scope.account);
    const trash = set.byRole.get('trash')?.id;
    const inbox = set.byRole.get('inbox')?.id;
    if (!trash || !inbox) throw new Error(t('mail.error.noInbox'));
    dones.push(await restoreFromTrash(scope, trash, inbox, set.byId, label));
  }
  const count = refs(ctx).length;
  return finish(label, combine(dones), t('mail.done.restored', { what: what(count) }), leavesView(view) ? refs(ctx).map(keyOf) : []);
}

/** Every ticked message is in Trash (or Trash is what's listed). */
const inTrash = (ctx: ActionContext): boolean => anyMail(ctx) && (viewRole() === 'trash' || refs(ctx).every((ref) => inRole(ref, 'trash')));

async function junk(ctx: ActionContext, isJunk: boolean, phishing = false): Promise<ActionResult> {
  let label = t(isJunk ? 'mail.action.spam' : 'mail.action.notSpam');
  if (phishing) label = t('mail.action.reportPhishing');
  const view = mailView.value;
  const dones: Done[] = [];
  for (const scope of scopesFor(refs(ctx), view)) {
    const set = setFor(scope.account);
    if (isJunk && !set.byRole.get('junk')) await special(set, 'junk');
    // Phishing is junk said louder: $phishing as well trains the filter and tells the server's reporting.
    const done = await markJunk(scope, isJunk, set.byRole, set.byId, label, phishing);
    if (!done) throw new Error(t(isJunk ? 'mail.error.noJunk' : 'mail.error.noInbox'));
    dones.push(done);
  }
  const count = refs(ctx).length;
  let message = isJunk ? t('mail.done.spam', { what: what(count) }) : t('mail.done.notSpam', { what: what(count) });
  if (phishing) message = t('mail.done.phishing', { what: what(count) });
  return finish(label, combine(dones), message, leavesView(view) ? refs(ctx).map(keyOf) : []);
}

async function moveOrCopy(ctx: ActionContext, copy: boolean): Promise<ActionResult | void> {
  const list = refs(ctx);
  const account = accountOf(list[0] ?? { kind: 'mail.email', id: '' });
  const set = setFor(account);
  const view = mailView.value;
  const exclude = new Set(!copy && view?.folder && view.account === account ? [view.folder] : []);
  const title = t(copy ? 'mail.action.copy' : 'mail.action.move');
  const target = await ask<string>((done) => <FolderPicker title={title} set={set} exclude={exclude} confirmLabel={title} onDone={done} />);
  if (!target) return undefined;
  const folder = mailboxName(mailboxSets.value.get(account)?.byId.get(target)) || t('mail.folder.theFolder');
  const dones = await Promise.all(scopesFor(list, view).map((scope) => moveTo(scope, target, title, set.byId, { copy })));
  const count = list.length;
  const message = t(copy ? 'mail.done.copied' : 'mail.done.moved', { what: what(count), folder });
  return finish(title, combine(dones), message, !copy && leavesView(view) && view?.folder !== target ? list.map(keyOf) : []);
}

async function tag(ctx: ActionContext): Promise<ActionResult | void> {
  const list = refs(ctx);
  const tags = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  const start = new Map<string, TriState>();
  for (const item of tags) {
    const on = list.filter((ref) => shownEmails(ref).some((email) => has(email.keywords, item.keyword))).length;
    start.set(item.keyword, triState(on, list.length));
  }
  const changes = await ask<Readonly<Record<string, boolean>>>((done) => <TagPicker start={start} onDone={done} />);
  if (!changes || !Object.keys(changes).length) return undefined;
  const label = t('mail.action.tag');
  const dones = await Promise.all(scopesFor(list, mailView.value).map((scope) => setKeywords(scope, changes, label)));
  return finish(label, combine(dones), t('mail.done.tagged', { what: what(list.length) }));
}

/** Flip a keyword: on for all when any lacks it, else off for all. */
async function toggle(ctx: ActionContext, keyword: string, labels: { on: string; off: string }, force?: boolean): Promise<ActionResult> {
  const list = refs(ctx);
  const on = force ?? list.some((ref) => !shownEmails(ref).some((email) => has(email.keywords, keyword)));
  const label = on ? labels.on : labels.off;
  // Unread marks the newest message of a conversation; read marks them all.
  const pick = keyword === KEYWORD.seen && !on ? 'latest' : 'all';
  const dones = await Promise.all(scopesFor(list, mailView.value).map((scope) => setKeyword(scope, keyword, on, label, pick)));
  return finish(label, combine(dones), t('mail.done.marked', { action: label, what: what(list.length) }));
}

function isUnread(ref: EntityRef): boolean {
  return shownEmails(ref).some((email) => !has(email.keywords, KEYWORD.seen));
}

async function cancelTimers(ids: readonly string[]): Promise<void> {
  await Promise.all(ids.map((id) => getEngine().http.del(`/api/timers/${encodeURIComponent(id)}`).catch(() => undefined)));
}

/** How many of the chosen messages carry something: none, all or some. */
function triState(on: number, total: number): TriState {
  if (on === 0) return 'off';
  return on === total ? 'on' : 'some';
}

interface SnoozeScope {
  readonly account: string;
  readonly snoozed: string;
  readonly from: string | null;
  readonly ids: readonly string[];
}

/** Move one scope's mail to Snoozed (and out of where it was); returns what was done. */
async function snoozeScope(scope: Scope, label: string, dones: Done[]): Promise<SnoozeScope> {
  const set = setFor(scope.account);
  const inbox = set.byRole.get('inbox')?.id ?? null;
  const snoozed = await special(set, 'snoozed');
  const from = scope.folder && scope.folder !== snoozed ? scope.folder : inbox;
  const emails = await messagesFor(scope, scope.folder ? 'folder' : 'all');
  const update = new Map<string, Record<string, unknown>>();
  for (const email of emails) {
    // $wassnoozed stays when the timer brings it back, so the Inbox lists it at the top (list/snoozed.ts).
    const patch: Record<string, unknown> = { [`mailboxIds/${snoozed}`]: true, 'keywords/$snoozed': true, [`keywords/${KEYWORD.wasSnoozed}`]: true };
    if (from && from !== snoozed && has(email.mailboxIds, from)) patch[`mailboxIds/${from}`] = null;
    update.set(email.id, patch);
  }
  dones.push(applyUpdates(scope.account, update, label));
  return { account: scope.account, snoozed, from, ids: emails.map((email) => email.id) };
}

/** The server's timers that bring snoozed mail back, in batches. */
async function snoozeTimers(moved: SnoozeScope, at: number, timers: string[]): Promise<void> {
  for (let start = 0; start < moved.ids.length; start += SNOOZE_BATCH) {
    const timer = await getEngine().http.post<{ id: string }>('/api/timers', {
      kind: 'mail.snooze',
      dueAt: new Date(at).toISOString(),
      payload: { accountId: moved.account, emailIds: moved.ids.slice(start, start + SNOOZE_BATCH), snoozedMailboxId: moved.snoozed, ...(moved.from ? { returnMailboxId: moved.from } : {}), markUnread: getSetting<boolean>('mail.snooze_unread') ?? true },
    });
    timers.push(timer.id);
  }
}

async function snooze(ctx: ActionContext): Promise<ActionResult | void> {
  const at = await ask<number>((done) => <WhenPicker title={t('mail.action.snooze')} presets={snoozePresets()} onDone={done} />);
  if (at === null) return undefined;
  const label = t('mail.action.snooze');
  const view = mailView.value;
  const dones: Done[] = [];
  const timers: string[] = [];
  try {
    for (const scope of scopesFor(refs(ctx), view)) {
      const moved = await snoozeScope(scope, label, dones);
      await snoozeTimers(moved, at, timers);
    }
  } catch (error) {
    await combine(dones).undo();
    await cancelTimers(timers);
    throw error;
  }
  const when = formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const count = refs(ctx).length;
  return finish(label, combine(dones), t('mail.done.snoozed', { what: what(count), when }), refs(ctx).map(keyOf), () => cancelTimers(timers));
}

interface TimerRow {
  readonly id: string;
  readonly state: string;
  readonly payload: { readonly accountId?: string; readonly emailIds?: readonly string[]; readonly emailId?: string };
}

async function timersOf(kind: string): Promise<readonly TimerRow[]> {
  const answer = await getEngine().http.get<{ items?: readonly TimerRow[] }>(`/api/timers?kind=${encodeURIComponent(kind)}`);
  return (answer.items ?? []).filter((timer) => timer.state === 'pending');
}

async function unsnooze(ctx: ActionContext): Promise<ActionResult> {
  const label = t('mail.action.unsnooze');
  const view = mailView.value;
  const dones: Done[] = [];
  const moved = new Set<string>();
  for (const scope of scopesFor(refs(ctx), view)) {
    const set = setFor(scope.account);
    const inbox = set.byRole.get('inbox')?.id;
    const snoozed = set.byRole.get('snoozed')?.id ?? set.list.find((box) => !box.parentId && box.name === t('mail.folder.default.snoozed'))?.id;
    if (!inbox) throw new Error(t('mail.error.noInbox'));
    const emails = await messagesFor(scope, 'all');
    const update = new Map<string, Record<string, unknown>>();
    for (const email of emails) {
      // Brought back by hand: it goes where it was, not to the top.
      const patch: Record<string, unknown> = { [`mailboxIds/${inbox}`]: true, 'keywords/$snoozed': null, [`keywords/${KEYWORD.wasSnoozed}`]: null };
      if (snoozed && has(email.mailboxIds, snoozed)) patch[`mailboxIds/${snoozed}`] = null;
      update.set(email.id, patch);
      moved.add(`${scope.account}\n${email.id}`);
    }
    dones.push(applyUpdates(scope.account, update, label));
  }
  // Timers that only held these messages go; others skip them when they fire.
  const pending = await timersOf('mail.snooze').catch(() => []);
  await cancelTimers(pending.filter((timer) => (timer.payload.emailIds ?? []).every((id) => moved.has(`${timer.payload.accountId ?? ''}\n${id}`))).map((timer) => timer.id));
  return finish(label, combine(dones), t('mail.done.unsnoozed', { what: what(refs(ctx).length) }), leavesView(view) ? refs(ctx).map(keyOf) : []);
}

function followUpPresets(now = Date.now()): Preset[] {
  return [1, 2, 3, 7].map((days) => ({ id: `d${days}`, label: plural('mail.when.inDays', days), at: now + days * 86_400_000 }));
}

async function remind(ctx: ActionContext): Promise<ActionResult | void> {
  const at = await ask<number>((done) => <WhenPicker title={t('mail.action.followUp')} presets={followUpPresets()} onDone={done} />);
  if (at === null) return undefined;
  const list = refs(ctx);
  const made = await Promise.all(list.map((ref) => followUp(accountOf(ref), ref.id, at)));
  const when = formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  return {
    message: t('mail.done.followUp', { when }),
    undo: () => cancelTimers(made.map((timer) => timer.id)),
  };
}

async function mute(ctx: ActionContext, on: boolean): Promise<ActionResult> {
  const label = t(on ? 'mail.action.mute' : 'mail.action.unmute');
  const view = mailView.value;
  const dones: Done[] = [];
  for (const scope of scopesFor(refs(ctx), view)) {
    const all = { ...scope, conversations: true };
    if (!on) {
      dones.push(await setKeyword(all, KEYWORD.muted, false, label));
      continue;
    }
    // Muting also takes the conversation out of the Inbox.
    const set = setFor(scope.account);
    const inbox = set.byRole.get('inbox')?.id;
    dones.push(await setKeyword(all, KEYWORD.muted, true, label));
    if (inbox && (scope.folder === inbox || !scope.folder)) dones.push(await moveTo({ ...all, folder: inbox }, await special(set, 'archive'), label, set.byId));
  }
  const count = refs(ctx).length;
  return finish(label, combine(dones), t(on ? 'mail.done.muted' : 'mail.done.unmuted', { what: what(count) }), on && viewRole() === 'inbox' ? refs(ctx).map(keyOf) : []);
}

async function block(ctx: ActionContext): Promise<ActionResult | void> {
  const byAccount = new Map<string, Set<string>>();
  for (const ref of refs(ctx)) {
    const sender = emailOf(accountOf(ref), ref.id)?.from?.[0]?.email?.toLowerCase();
    if (sender) byAccount.set(accountOf(ref), (byAccount.get(accountOf(ref)) ?? new Set()).add(sender));
  }
  const all = [...new Set([...byAccount.values()].flatMap((set) => [...set]))];
  if (!all.length) return undefined;
  const ok = await confirmDialog({
    title: plural('mail.confirm.blockTitle', all.length),
    body: t('mail.confirm.block', { list: all.join(', ') }),
    confirmLabel: t('mail.action.block'),
    danger: true,
  });
  if (!ok) return undefined;
  for (const [account, senders] of byAccount) await addSenders('x:BlockedSender', account, [...senders]);
  const moved = await junk(ctx, true).catch(() => null);
  const unblock = async () => {
    for (const [account, senders] of byAccount) {
      const entries = await readSenders('x:BlockedSender', account);
      await removeSenders(
        'x:BlockedSender',
        account,
        entries.filter((entry) => senders.has(entry.address.toLowerCase())).map((entry) => entry.id),
      );
    }
  };
  return {
    message: plural('mail.done.blocked', all.length, { list: all.join(', ') }),
    undo: async () => {
      await unblock();
      await moved?.undo?.();
    },
  };
}

// -- Writing ------------------------------------------------------------------------

/** Every composer opens through openComposer, so the compose-window setting applies. */
function openCompose(mode: ComposeMode, account: string | null, emailId: string | null, emailIds?: readonly string[]): void {
  openComposer(composeValue({ mode, account, emailId, ...(emailIds ? { emailIds } : {}) }), mailView.value?.route ?? null);
}

function composeFor(ctx: ActionContext, mode: ComposeMode): Promise<void> {
  const ref = refs(ctx)[0];
  if (ref) openCompose(mode, accountOf(ref), ref.id);
  return Promise.resolve();
}

// -- Reading tools --------------------------------------------------------------------

async function detailOf(ref: EntityRef): Promise<Email | null> {
  const records = await loadRecords<Email>(whereOf(accountOf(ref), 'Email'), [ref.id], [...DETAIL_PROPS, 'blobId']);
  return records.get(ref.id) ?? null;
}

function fileName(subject: string | null | undefined): string {
  const clean = (subject ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${clean || t('mail.list.noSubject')}.eml`;
}

async function download(ctx: ActionContext): Promise<ActionResult> {
  const list = refs(ctx).slice(0, MAX_DOWNLOADS);
  for (const ref of list) {
    const email = await detailOf(ref);
    if (!email?.blobId) continue;
    const name = fileName(email.subject);
    startDownload(downloadUrl(accountOf(ref), email.blobId, name), name);
  }
  return { message: plural('mail.done.downloading', list.length) };
}

async function printDoc(ref: EntityRef): Promise<void> {
  const email = await detailOf(ref);
  if (!email) throw new Error(t('mail.error.notFound'));
  let doc = frameDocOf(keyOf(ref));
  if (!doc) {
    // Not on screen: print it the way the reader would show it, without remote images.
    const body = await loadBody(accountOf(ref), ref.id);
    const cleaned = cleanHtml(body.html || textToHtml(body.text), { images: { kind: 'block' }, inline: () => null });
    doc = new DOMParser().parseFromString(`<!doctype html><html><head><style>${cleaned.css}</style></head><body>${cleaned.html}</body></html>`, 'text/html');
  }
  printMessage(accountOf(ref), email, doc);
}

async function showOriginal(ctx: ActionContext): Promise<void> {
  const ref = refs(ctx)[0];
  if (!ref) return;
  const email = await detailOf(ref);
  if (!email?.blobId) throw new Error(t('mail.error.notFound'));
  const blobId = email.blobId;
  await ask<null>((done) => <SourceDialog account={accountOf(ref)} blobId={blobId} name={fileName(email.subject)} onDone={done} />);
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([currentLanguage()], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

async function translate(ctx: ActionContext): Promise<ActionResult | void> {
  const ref = refs(ctx)[0];
  const doc = ref ? frameDocOf(keyOf(ref)) : null;
  if (!doc) {
    toast({ message: t('mail.translate.openFirst'), tone: 'info' });
    return undefined;
  }
  if (isTranslated(doc)) {
    restoreOriginal(doc);
    return { message: t('mail.translate.original') };
  }
  const result = await translateDocument(doc);
  if (!result.ok) {
    toast({ message: t(`mail.translate.${result.reason}`), tone: 'info' });
    return undefined;
  }
  return {
    message: t('mail.translate.done', { language: languageName(result.from) }),
    undo: () => {
      restoreOriginal(doc);
      return Promise.resolve();
    },
  };
}

// -- Moving around ------------------------------------------------------------------

function openKey(view: MailView, key: string): void {
  const { account, id } = splitKey(key);
  listSelection.value?.setActive(key);
  go(view.route, { email: id, emailAccount: account === view.account ? null : account });
}

function step(delta: 1 | -1): Promise<void> {
  const view = mailView.value;
  if (!view?.listed.length) return Promise.resolve();
  const keys = view.listed;
  const selection = listSelection.value;
  if (view.open) {
    const at = keys.indexOf(rowKey(view.open.account, view.open.id));
    const next = keys[at < 0 ? 0 : at + delta];
    if (next) openKey(view, next);
    return Promise.resolve();
  }
  const active = selection?.active.peek() ?? null;
  const at = active ? keys.indexOf(active) : -1;
  const next = keys[Math.min(Math.max(at + delta, 0), keys.length - 1)];
  if (next) selection?.setActive(next);
  return Promise.resolve();
}

function selectWhere(test: (email: Email | null | undefined) => boolean): Promise<void> {
  const view = mailView.value;
  const selection = listSelection.value;
  if (!view || !selection) return Promise.resolve();
  selection.selectAll(
    view.listed.filter((key) => {
      const { account, id } = splitKey(key);
      return test(emailOf(account, id));
    }),
  );
  return Promise.resolve();
}

function goTo(patch: (route: MailRoute) => Partial<MailRoute> | null): Promise<void> {
  const route = currentRoute();
  const next = patch(route);
  if (next) navigate(routeUrl(place(route, next)));
  return Promise.resolve();
}

function roleBox(route: MailRoute, role: string): Partial<MailRoute> | null {
  const account = route.account ?? mailView.value?.account ?? [...mailboxSets.value.keys()][0] ?? null;
  const box = account ? mailboxSets.value.get(account)?.byRole.get(role) : undefined;
  return box ? { account: route.account, box: box.id } : null;
}

// -- The list's extras -----------------------------------------------------------------

/** Move or copy mail into a folder of another mailbox (an account of one's own, or a shared or group mailbox). */
async function toAccount(ctx: ActionContext, move: boolean): Promise<ActionResult | void> {
  const list = refs(ctx);
  const from = accountOf(list[0] ?? { kind: 'mail.email', id: '' });
  const title = t(move ? 'mail.action.moveToAccount' : 'mail.action.copyToAccount');
  const target = await ask<string>((done) => <AccountPicker title={title} exclude={from} onDone={done} />);
  if (!target) return undefined;
  const set = setFor(target);
  const folder = await ask<string>((done) => <FolderPicker title={title} set={set} exclude={new Set()} confirmLabel={title} onDone={done} />);
  if (!folder) return undefined;
  const view = mailView.value;
  const dones = await Promise.all(scopesFor(list, view).map((scope) => transferTo(scope, target, folder, move, title)));
  const name = mailboxName(set.byId.get(folder)) || t('mail.folder.theFolder');
  const message = t(move ? 'mail.done.moved' : 'mail.done.copied', { what: what(list.length), folder: name });
  return finish(title, combine(dones), message, move && leavesView(view) ? list.map(keyOf) : []);
}

/** The draft to edit for a row: the message itself, or the newest draft in its conversation. */
function draftOf(ref: EntityRef): string | null {
  if (has(emailOf(accountOf(ref), ref.id)?.keywords, KEYWORD.draft)) return ref.id;
  let newest: Email | null = null;
  for (const email of shownEmails(ref)) {
    if (has(email.keywords, KEYWORD.draft) && (email.receivedAt ?? '') >= (newest?.receivedAt ?? '')) newest = email;
  }
  return newest?.id ?? null;
}

/** Shift+J / Shift+K: tick the next (or previous) row too, as Shift+arrow does in the list. */
function extendSelection(delta: 1 | -1): Promise<void> {
  const view = mailView.value;
  const selection = listSelection.value;
  if (!view?.listed.length || !selection) return Promise.resolve();
  const keys = view.listed;
  const active = selection.active.peek() ?? (view.open ? rowKey(view.open.account, view.open.id) : null);
  const at = active ? keys.indexOf(active) : -1;
  const start = at < 0 ? keys[0] : active;
  if (!start) return Promise.resolve();
  // Tick where it starts (that is the anchor), then reach out from it.
  if (!selection.isSelected(start)) selection.toggle(start);
  const next = at < 0 ? undefined : keys[Math.min(Math.max(at + delta, 0), keys.length - 1)];
  if (next) selection.extendTo(next, keys);
  return Promise.resolve();
}

async function copyLink(ctx: ActionContext): Promise<ActionResult | void> {
  const ref = refs(ctx)[0];
  if (!ref) return undefined;
  await navigator.clipboard.writeText(messageLink(accountOf(ref), ref.id));
  return { message: t('mail.done.linkCopied') };
}

/** Search for mail from this row's sender (all mail, not one folder). */
function findFrom(ctx: ActionContext): Promise<void> {
  const ref = refs(ctx)[0];
  const sender = ref ? emailOf(accountOf(ref), ref.id)?.from?.[0]?.email : undefined;
  if (sender) go(currentRoute(), { q: `from:${sender}`, scope: 'mail', view: null, email: null, emailAccount: null, reader: null });
  return Promise.resolve();
}

// -- The definitions ------------------------------------------------------------------

export const MAIL_ACTIONS: readonly ActionDef[] = [
  // Writing
  { id: 'mail.compose', label: 'mail.action.compose', icon: 'square-pen', shortcut: 'c', group: 'write', when: inMail, run: () => {
      openCompose('new', null, null);
      return Promise.resolve();
    } },
  { id: 'mail.reply', label: 'mail.action.reply', icon: 'reply', shortcut: 'r', group: 'write', when: oneMail, run: (ctx) => composeFor(ctx, 'reply') },
  { id: 'mail.replyAll', label: 'mail.action.replyAll', icon: 'reply-all', shortcut: 'a', group: 'write', when: oneMail, run: (ctx) => composeFor(ctx, 'replyAll') },
  { id: 'mail.forward', label: 'mail.action.forward', icon: 'forward', shortcut: 'f', group: 'write', when: oneMail, run: (ctx) => composeFor(ctx, 'forward') },
  { id: 'mail.redirect', label: 'mail.action.redirect', icon: 'corner-up-right', group: 'write', when: oneMail, run: (ctx) => composeFor(ctx, 'redirect') },
  { id: 'mail.editAsNew', label: 'mail.action.editAsNew', icon: 'copy', group: 'write', when: oneMail, run: (ctx) => composeFor(ctx, 'editAsNew') },
  {
    id: 'mail.editDraft',
    label: 'mail.action.editDraft',
    icon: 'square-pen',
    group: 'write',
    when: (ctx) => oneMail(ctx) && refs(ctx).some((ref) => draftOf(ref) !== null),
    run: (ctx) => {
      const ref = refs(ctx)[0];
      const draft = ref ? draftOf(ref) : null;
      if (ref && draft) openCompose('draft', accountOf(ref), draft);
      return Promise.resolve();
    },
  },

  // Organising
  { id: 'mail.archive', label: 'mail.action.archive', icon: 'archive', shortcut: 'e', group: 'organise', bulk: true, swipe: true, rule: 'moveTo', when: (ctx) => anyMail(ctx) && viewRole() !== 'archive', run: archive },
  { id: 'mail.delete', label: 'mail.action.delete', icon: 'trash', shortcut: ['#', 'delete'], group: 'organise', bulk: true, swipe: true, danger: true, rule: 'discard', when: anyMail, run: (ctx) => deleteMail(ctx, false) },
  { id: 'mail.deleteMessage', label: 'mail.action.deleteMessage', icon: 'trash', group: 'organise', danger: true, when: oneMail, run: (ctx) => deleteMail(ctx, true) },
  { id: 'mail.deleteForever', label: 'mail.action.deleteForever', icon: 'trash-2', group: 'organise', danger: true, when: (ctx) => anyMail(ctx) && !inTrash(ctx) && viewRole() !== 'junk', run: (ctx) => deleteMail(ctx, false, true) },
  { id: 'mail.restore', label: 'mail.action.restore', icon: 'undo-2', group: 'organise', bulk: true, when: inTrash, run: restore },
  { id: 'mail.reportPhishing', label: 'mail.action.reportPhishing', icon: 'triangle-alert', group: 'organise', bulk: true, when: (ctx) => anyMail(ctx) && viewRole() !== 'junk', run: (ctx) => junk(ctx, true, true) },
  { id: 'mail.moveToAccount', label: 'mail.action.moveToAccount', icon: 'folder-input', group: 'organise', bulk: true, when: (ctx) => oneAccount(ctx) && mailboxSets.value.size > 1, run: (ctx) => toAccount(ctx, true) },
  { id: 'mail.copyToAccount', label: 'mail.action.copyToAccount', icon: 'copy-plus', group: 'organise', bulk: true, when: (ctx) => oneAccount(ctx) && mailboxSets.value.size > 1, run: (ctx) => toAccount(ctx, false) },
  { id: 'mail.spam', label: 'mail.action.spam', icon: 'shield-alert', shortcut: '!', group: 'organise', bulk: true, swipe: true, when: (ctx) => anyMail(ctx) && viewRole() !== 'junk', run: (ctx) => junk(ctx, true) },
  { id: 'mail.notSpam', label: 'mail.action.notSpam', icon: 'shield-check', group: 'organise', bulk: true, when: (ctx) => anyMail(ctx) && (viewRole() === 'junk' || refs(ctx).some((ref) => inRole(ref, 'junk') || has(emailOf(accountOf(ref), ref.id)?.keywords, KEYWORD.junk))), run: (ctx) => junk(ctx, false) },
  { id: 'mail.move', label: 'mail.action.move', icon: 'folder-input', shortcut: 'v', group: 'organise', bulk: true, swipe: true, rule: 'moveTo', when: oneAccount, run: (ctx) => moveOrCopy(ctx, false) },
  { id: 'mail.copy', label: 'mail.action.copy', icon: 'copy-plus', group: 'organise', bulk: true, rule: 'copyTo', when: oneAccount, run: (ctx) => moveOrCopy(ctx, true) },
  {
    id: 'mail.removeFromFolder',
    label: 'mail.action.removeFromFolder',
    icon: 'folder-minus',
    shortcut: 'y',
    group: 'organise',
    bulk: true,
    when: (ctx) => anyMail(ctx) && !!mailView.value?.folder && viewRole() === null,
    run: async (ctx) => {
      const label = t('mail.action.removeFromFolder');
      const view = mailView.value;
      const dones = await Promise.all(scopesFor(refs(ctx), view).map((scope) => removeFromFolder(scope, label)));
      const done = combine(dones);
      if (!done.count) return { message: t('mail.done.onlyFolder') };
      return finish(label, done, t('mail.done.removed', { what: what(refs(ctx).length) }), refs(ctx).map(keyOf));
    },
  },
  { id: 'mail.tag', label: 'mail.action.tag', icon: 'tag', shortcut: 'l', group: 'organise', bulk: true, swipe: true, rule: 'addKeywords', when: anyMail, run: tag },
  { id: 'mail.snooze', label: 'mail.action.snooze', icon: 'clock', shortcut: 'b', group: 'organise', bulk: true, swipe: true, when: (ctx) => anyMail(ctx) && viewRole() !== 'snoozed', run: snooze },
  { id: 'mail.unsnooze', label: 'mail.action.unsnooze', icon: 'alarm-clock-off', group: 'organise', bulk: true, when: (ctx) => anyMail(ctx) && (viewRole() === 'snoozed' || refs(ctx).some((ref) => has(emailOf(accountOf(ref), ref.id)?.keywords, '$snoozed'))), run: unsnooze },
  { id: 'mail.followUp', label: 'mail.action.followUp', icon: 'bell-ring', group: 'organise', bulk: true, when: anyMail, run: remind },
  { id: 'mail.mute', label: 'mail.action.mute', icon: 'bell-off', shortcut: 'm', group: 'organise', bulk: true, when: (ctx) => anyMail(ctx) && !refs(ctx).every((ref) => has(emailOf(accountOf(ref), ref.id)?.keywords, KEYWORD.muted)), run: (ctx) => mute(ctx, true) },
  { id: 'mail.unmute', label: 'mail.action.unmute', icon: 'bell', group: 'organise', bulk: true, when: (ctx) => anyMail(ctx) && refs(ctx).some((ref) => has(emailOf(accountOf(ref), ref.id)?.keywords, KEYWORD.muted)), run: (ctx) => mute(ctx, false) },

  // Marking
  {
    id: 'mail.toggleRead',
    label: 'mail.action.toggleRead',
    icon: 'mail-open',
    group: 'mark',
    bulk: true,
    swipe: true,
    rule: 'addKeywords',
    when: anyMail,
    run: (ctx) => toggle(ctx, KEYWORD.seen, { on: t('mail.action.markRead'), off: t('mail.action.markUnread') }, refs(ctx).some(isUnread)),
  },
  { id: 'mail.markRead', label: 'mail.action.markRead', icon: 'mail-open', shortcut: 'shift+i', group: 'mark', bulk: true, when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.seen, { on: t('mail.action.markRead'), off: t('mail.action.markUnread') }, true) },
  { id: 'mail.markUnread', label: 'mail.action.markUnread', icon: 'mail', shortcut: 'shift+u', group: 'mark', bulk: true, when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.seen, { on: t('mail.action.markRead'), off: t('mail.action.markUnread') }, false) },
  { id: 'mail.toggleStar', label: 'mail.action.toggleStar', icon: 'star', shortcut: 's', group: 'mark', bulk: true, swipe: true, rule: 'addKeywords', when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.flagged, { on: t('mail.action.star'), off: t('mail.action.unstar') }) },
  { id: 'mail.togglePin', label: 'mail.action.togglePin', icon: 'pin', group: 'mark', bulk: true, swipe: true, when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.pinned, { on: t('mail.action.pin'), off: t('mail.action.unpin') }) },
  { id: 'mail.important', label: 'mail.action.important', icon: 'chevrons-up', shortcut: ['+', '='], group: 'mark', bulk: true, when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.important, { on: t('mail.action.important'), off: t('mail.action.notImportant') }, true) },
  { id: 'mail.notImportant', label: 'mail.action.notImportant', icon: 'chevrons-down', shortcut: '-', group: 'mark', bulk: true, when: anyMail, run: (ctx) => toggle(ctx, KEYWORD.important, { on: t('mail.action.important'), off: t('mail.action.notImportant') }, false) },

  // Senders
  { id: 'mail.blockSender', label: 'mail.action.block', icon: 'ban', group: 'sender', bulk: true, danger: true, when: anyMail, run: block },
  {
    id: 'mail.filterLike',
    label: 'mail.action.filterLike',
    icon: 'filter',
    group: 'sender',
    when: oneMail,
    run: (ctx) => {
      const ref = refs(ctx)[0];
      if (ref) navigate(`/mail/settings/rules?like=${encodeURIComponent(accountOf(ref))}:${encodeURIComponent(ref.id)}`);
      return Promise.resolve();
    },
  },

  // Reading tools
  {
    id: 'mail.openNewWindow',
    label: 'mail.action.openNewWindow',
    icon: 'external-link',
    group: 'tools',
    when: oneMail,
    run: (ctx) => {
      const ref = refs(ctx)[0];
      if (ref) popOutMessage(accountOf(ref), ref.id);
      return Promise.resolve();
    },
  },
  {
    id: 'mail.forwardAttached',
    label: 'mail.action.forwardAttached',
    icon: 'paperclip',
    group: 'write',
    bulk: true,
    when: (ctx) => anyMail(ctx) && oneAccount(ctx),
    run: (ctx) => {
      const list = refs(ctx);
      const first = list[0];
      if (first) openCompose('attach', accountOf(first), first.id, list.map((ref) => ref.id));
      return Promise.resolve();
    },
  },
  {
    id: 'mail.print',
    label: 'mail.action.print',
    icon: 'printer',
    shortcut: 'mod+p',
    group: 'tools',
    when: (ctx) => oneMail(ctx) && !editing(),
    run: async (ctx) => {
      const ref = refs(ctx)[0];
      if (ref) await printDoc(ref);
    },
  },
  { id: 'mail.download', label: 'mail.action.download', icon: 'download', group: 'tools', bulk: true, when: anyMail, run: download },
  { id: 'mail.showOriginal', label: 'mail.action.showOriginal', icon: 'file-code', group: 'tools', when: oneMail, run: showOriginal },
  { id: 'mail.copyLink', label: 'mail.action.copyLink', icon: 'link', group: 'tools', when: oneMail, run: copyLink },
  {
    id: 'mail.createEvent',
    label: 'mail.action.createEvent',
    icon: 'calendar-plus',
    group: 'tools',
    when: (ctx) => oneMail(ctx) && !!calendarAccount(),
    run: async (ctx) => {
      const ref = refs(ctx)[0];
      const email = ref ? (emailOf(accountOf(ref), ref.id) ?? (await detailOf(ref))) : null;
      if (!ref || !email) return;
      // The reader's "turn into an event" dialog, loaded when first used.
      const { turnIntoEvent } = await import('./reader/turn-into');
      await turnIntoEvent(accountOf(ref), email);
    },
  },
  { id: 'mail.findFrom', label: 'mail.action.findFrom', icon: 'search', group: 'sender', when: (ctx) => oneMail(ctx) && refs(ctx).some((ref) => !!emailOf(accountOf(ref), ref.id)?.from?.[0]?.email), run: findFrom },
  {
    id: 'mail.refresh',
    label: 'mail.action.refresh',
    icon: 'refresh-cw',
    shortcut: 'f5',
    group: 'tools',
    when: onList,
    run: async () => {
      const done = await refreshList();
      return done ? { message: t('mail.done.refreshed') } : undefined;
    },
  },
  { id: 'mail.translate', label: 'mail.action.translate', icon: 'languages', group: 'tools', when: (ctx) => oneMail(ctx) && canTranslate(), run: translate },

  // Moving around
  { id: 'mail.next', label: 'mail.action.next', icon: 'chevron-down', shortcut: 'j', group: 'move', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => step(1) },
  { id: 'mail.previous', label: 'mail.action.previous', icon: 'chevron-up', shortcut: 'k', group: 'move', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => step(-1) },
  {
    id: 'mail.open',
    label: 'mail.action.open',
    icon: 'mail-open',
    shortcut: 'o',
    group: 'move',
    when: (ctx) => onList(ctx) && !!listSelection.value?.active.peek(),
    run: () => {
      const view = mailView.value;
      const active = listSelection.value?.active.peek();
      if (view && active) openKey(view, active);
      return Promise.resolve();
    },
  },
  {
    id: 'mail.backToList',
    label: 'mail.action.backToList',
    icon: 'arrow-left',
    shortcut: 'u',
    group: 'move',
    when: (ctx) => onList(ctx) && !!mailView.value?.open,
    run: () => {
      const view = mailView.value;
      if (view) go(view.route, { email: null, emailAccount: null, reader: null });
      return Promise.resolve();
    },
  },
  {
    id: 'mail.select',
    label: 'mail.action.select',
    icon: 'square-check',
    shortcut: 'x',
    group: 'select',
    when: (ctx) => onList(ctx) && !!listSelection.value?.active.peek(),
    run: () => {
      const selection = listSelection.value;
      const active = selection?.active.peek();
      if (selection && active) selection.toggle(active);
      return Promise.resolve();
    },
  },
  { id: 'mail.selectAll', label: 'mail.action.selectAll', icon: 'list-checks', shortcut: '* a', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => selectWhere(() => true) },
  { id: 'mail.selectNext', label: 'mail.action.selectNext', icon: 'chevron-down', shortcut: 'shift+j', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => extendSelection(1) },
  { id: 'mail.selectPrevious', label: 'mail.action.selectPrevious', icon: 'chevron-up', shortcut: 'shift+k', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => extendSelection(-1) },
  {
    id: 'mail.selectNone',
    label: 'mail.action.selectNone',
    icon: 'square',
    shortcut: '* n',
    group: 'select',
    when: (ctx) => onList(ctx) && (listSelection.value?.count.peek() ?? 0) > 0,
    run: () => {
      listSelection.value?.clear();
      return Promise.resolve();
    },
  },
  { id: 'mail.selectRead', label: 'mail.action.selectRead', icon: 'mail-open', shortcut: '* r', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => selectWhere((email) => has(email?.keywords, KEYWORD.seen)) },
  { id: 'mail.selectUnread', label: 'mail.action.selectUnread', icon: 'mail', shortcut: '* u', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => selectWhere((email) => !!email && !has(email.keywords, KEYWORD.seen)) },
  { id: 'mail.selectStarred', label: 'mail.action.selectStarred', icon: 'star', shortcut: '* s', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => selectWhere((email) => has(email?.keywords, KEYWORD.flagged)) },
  { id: 'mail.selectUnstarred', label: 'mail.action.selectUnstarred', icon: 'star-off', shortcut: '* t', group: 'select', when: (ctx) => onList(ctx) && !!mailView.value?.listed.length, run: () => selectWhere((email) => !!email && !has(email.keywords, KEYWORD.flagged)) },

  { id: 'mail.goInbox', label: 'mail.action.goInbox', icon: 'inbox', shortcut: 'g i', group: 'go', when: inMail, run: () => goTo(() => ({ box: null, view: null })) },
  { id: 'mail.goStarred', label: 'mail.action.goStarred', icon: 'star', shortcut: 'g s', group: 'go', when: inMail, run: () => goTo(() => ({ view: 'all:starred' })) },
  { id: 'mail.goSent', label: 'mail.action.goSent', icon: 'send', shortcut: 'g t', group: 'go', when: inMail, run: () => goTo((route) => roleBox(route, 'sent')) },
  { id: 'mail.goDrafts', label: 'mail.action.goDrafts', icon: 'square-pen', shortcut: 'g d', group: 'go', when: inMail, run: () => goTo((route) => roleBox(route, 'drafts')) },
  { id: 'mail.goAll', label: 'mail.action.goAll', icon: 'mails', shortcut: 'g a', group: 'go', when: inMail, run: () => goTo(() => ({ view: 'all:all' })) },
  { id: 'mail.goSnoozed', label: 'mail.action.goSnoozed', icon: 'clock', group: 'go', when: inMail, run: () => goTo((route) => roleBox(route, 'snoozed') ?? { view: 'all:snoozed' }) },
  { id: 'mail.goScheduled', label: 'mail.action.goScheduled', icon: 'calendar-clock', group: 'go', when: inMail, run: () => goTo(() => ({ view: 'all:scheduled' })) },
  { id: 'mail.goTrash', label: 'mail.action.goTrash', icon: 'trash-2', group: 'go', when: inMail, run: () => goTo((route) => roleBox(route, 'trash')) },
  { id: 'mail.goJunk', label: 'mail.action.goJunk', icon: 'shield-alert', group: 'go', when: inMail, run: () => goTo((route) => roleBox(route, 'junk')) },
  {
    id: 'mail.search',
    label: 'mail.action.search',
    icon: 'search',
    shortcut: '/',
    group: 'go',
    when: onList,
    run: () => {
      document.querySelector<HTMLElement>('.mail-search input, .mail-search [contenteditable="true"]')?.focus();
      return Promise.resolve();
    },
  },
  {
    id: 'mail.settings',
    label: 'mail.action.settings',
    icon: 'settings',
    group: 'go',
    when: inMail,
    run: () => {
      navigate('/mail/settings');
      return Promise.resolve();
    },
  },
  {
    id: 'mail.undo',
    label: 'mail.action.undo',
    icon: 'undo-2',
    shortcut: ['z', 'mod+z'],
    group: 'edit',
    when: (ctx) => inMail(ctx) && undoStack.value.length > 0 && !editing(),
    run: async () => {
      const last = takeLast();
      if (!last) return undefined;
      await last.done.undo();
      return { message: t('mail.done.undone', { action: last.label }) };
    },
  },
];

export default MAIL_ACTIONS;
