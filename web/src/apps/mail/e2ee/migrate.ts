// The `mail` migration (lib/e2ee/migrate runs it, docs/e2ee-format.md §11).
// Stalwart encrypts only mail stored after the switch goes on, and never
// drafts, so a Sent copy (a draft moved to Sent) stays readable. Two parts,
// both in the browser through JMAP (./reseal does each message):
//
// - "Also encrypt existing mail", only when the person asked for it (the
//   switch's `existing`): every folder, oldest first, in batches of 50; the
//   place is saved after each batch, so it goes on after a reload. Up to
//   three passes, since replaced messages can move. Once done it is noted
//   (`full`) and not run again.
// - Sent copies, for everyone with the switch on: Sent mail since the switch
//   went on (or since the last time this ran), which ./aftersend didn't get
//   to because the tab closed first. ./aftersend queues this migration again
//   after each plain send, so the next start runs it. Copies still in their
//   undo window, here or in another tab, are left for next time.
//
// Only the person's own mailbox. Encrypted mail, drafts, snoozed mail and
// messages over 35 MB are skipped. A message's id changes when it is
// encrypted; a follow-up reminder moves with it.
import type { Timer } from '@contracts/wire.generated';
import type { MigrateContext } from '@lib/e2ee';
import { getEngine } from '@engine';
import { loadSession, mailAccounts } from '../data/accounts';
import { getState } from './api';
import { keysOn } from './lib';
import { followUps, LISTED_PROPS, reseal, skip, waitingSent, type Listed } from './reseal';

export { skip } from './reseal';

const BATCH = 50;
const PASSES = 3;
/** Sent copies this new may still be undone in another tab: left for the next run. */
const RECENT_MS = 10 * 60_000;

type Filter = Readonly<Record<string, unknown>> | null;

async function page(account: string, position: number, filter: Filter): Promise<{ list: readonly Listed[]; total: number }> {
  const [query, got] = await getEngine().jmap([
    ['Email/query', { accountId: account, ...(filter ? { filter } : {}), sort: [{ property: 'receivedAt', isAscending: true }], position, limit: BATCH, calculateTotal: true }],
    ['Email/get', { accountId: account, '#ids': { resultOf: 0, name: 'Email/query', path: '/ids' }, properties: [...LISTED_PROPS], bodyProperties: ['type'] }],
  ]);
  return { list: (got?.list ?? []) as readonly Listed[], total: Number(query?.total ?? 0) };
}

interface Work {
  readonly account: string;
  readonly key: string;
  readonly existing: boolean;
  readonly onAt: number;
  readonly reminders: ReadonlyMap<string, Timer>;
}

/** The person's own mailbox and current key while the switch is on; null when there is nothing to do. */
async function workFor(): Promise<Work | null> {
  const lib = await keysOn();
  if (!lib) throw new Error('locked');
  let state: Awaited<ReturnType<typeof getState>>;
  try {
    state = await getState(lib);
  } catch (error) {
    // No Mail for this person (or the routes are off): nothing to move.
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 403 || status === 404) return null;
    throw error;
  }
  const key = state.keys.find((item) => item.fp === state.fp)?.publicKey;
  if (state.state !== 'on' || !key) return null;
  await loadSession();
  const own = mailAccounts(getEngine().session.value).find((account) => account.isPrimary && account.isPersonal);
  if (!own) return null;
  return { account: own.id, key, existing: state.existing, onAt: state.onAt ?? Date.now(), reminders: await followUps(own.id) };
}

/** What a run saves after each batch, so the next one goes on from there. */
interface Note {
  full: boolean;
  pass: number;
  position: number;
  done: number;
  sentSince: number | null;
}

function noteOf(saved: Readonly<Record<string, unknown>> | null): Note {
  const sentSince = Number(saved?.['sentSince']);
  return {
    full: saved?.['full'] === true,
    pass: Number(saved?.['pass'] ?? 0),
    position: Number(saved?.['position'] ?? 0),
    done: Number(saved?.['done'] ?? 0),
    sentSince: Number.isFinite(sentSince) && sentSince > 0 ? sentSince : null,
  };
}

const save = (ctx: MigrateContext, note: Note, total: number | null) => ctx.progress(note.done, total, { ...note });

/** One pass over every folder from `note.position`; how many it encrypted, or null when stopped. */
async function onePass(ctx: MigrateContext, work: Work, note: Note): Promise<number | null> {
  let changed = 0;
  for (;;) {
    if (ctx.signal.aborted) return null;
    const { list, total } = await page(work.account, note.position, null);
    if (!list.length) return changed;
    for (const email of list) {
      if (ctx.signal.aborted) return null;
      if (!skip(email) && (await reseal(work.account, email, work.key, work.reminders))) {
        note.done += 1;
        changed += 1;
      }
    }
    note.position += list.length;
    await save(ctx, note, total);
  }
}

/** "Also encrypt existing mail": passes until one finds nothing left. False when stopped. */
async function everything(ctx: MigrateContext, work: Work, note: Note): Promise<boolean> {
  for (; note.pass < PASSES; note.pass += 1, note.position = 0) {
    const changed = await onePass(ctx, work, note);
    if (changed === null) return false;
    if (!changed) break;
  }
  note.full = true;
  await save(ctx, note, null);
  return true;
}

async function sentFolder(account: string): Promise<string | null> {
  const [found] = await getEngine().jmap([['Mailbox/query', { accountId: account, filter: { role: 'sent' } }]]);
  const ids = (found?.ids ?? []) as readonly string[];
  return ids[0] ?? null;
}

const receivedAt = (email: Listed) => Date.parse(email.receivedAt ?? '') || 0;

interface SentRun {
  readonly filter: Filter;
  /** Copies received after this may still be undone somewhere: left for next time. */
  readonly settled: number;
  /** The oldest copy left for next time. */
  left: number;
}

/** One pass over the Sent copies; how many it encrypted, or null when stopped. */
async function sentPass(ctx: MigrateContext, work: Work, note: Note, run: SentRun): Promise<number | null> {
  let changed = 0;
  for (let position = 0; !ctx.signal.aborted; ) {
    const { list } = await page(work.account, position, run.filter);
    if (!list.length) return changed;
    for (const email of list) {
      if (ctx.signal.aborted) return null;
      if (skip(email)) continue;
      if (waitingSent.has(email.id) || receivedAt(email) > run.settled) run.left = Math.min(run.left, receivedAt(email));
      else if (await reseal(work.account, email, work.key, work.reminders)) {
        note.done += 1;
        changed += 1;
      }
    }
    position += list.length;
  }
  return null;
}

/** Sent copies since the switch went on (or since the last run). */
async function sentCopies(ctx: MigrateContext, work: Work, note: Note): Promise<void> {
  const sent = await sentFolder(work.account);
  if (!sent) return;
  const settled = Date.now() - RECENT_MS;
  const since = Math.max(work.onAt, note.sentSince ?? 0);
  const run: SentRun = { filter: { inMailbox: sent, after: new Date(since).toISOString().replace(/\.\d{3}Z$/, 'Z') }, settled, left: settled };
  for (let pass = 0; pass < PASSES; pass += 1) {
    const changed = await sentPass(ctx, work, note, run);
    if (changed === null) return;
    if (!changed) break;
  }
  // Next time from here, so what was left (still in its undo window) is looked at again.
  note.sentSince = Math.max(since, run.left - 1000);
  await save(ctx, note, null);
}

export default async function migrateMail(ctx: MigrateContext): Promise<void> {
  const work = await workFor();
  if (!work) return;
  const note = noteOf(ctx.saved);
  if (work.existing && !note.full && !(await everything(ctx, work, note))) return;
  await sentCopies(ctx, work, note);
}
