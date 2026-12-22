// Sent copies, encrypted after sending. A plain send (to someone outside
// Aird, to someone without the switch, or with Bcc) leaves a readable copy in
// Sent: Stalwart never encrypts drafts, and moving one to Sent keeps it as it
// is. Once the send can't be undone, this encrypts that copy to the sender's
// own key (./reseal). In case the tab closes first, the `mail` migration is
// queued again, so the next start's Sent pass (./migrate) does it instead.
import type { E2EELib } from '@kit/e2ee/lib';
import { getState } from './api';
import { keysOn } from './lib';
import { followUps, listed, ownAccount, reseal, skip, waitingSent } from './reseal';

/** Past the undo window before the copy is touched: Undo's toast, a slow server. */
const MARGIN_MS = 15_000;
/** Undo's toast is up at least this long (Composer's announceSent). */
const MIN_UNDO_MS = 5_000;
/** How long to wait for a migration round going in this tab. */
const RUN_WAIT_MS = 5_000;
const RUN_TRIES = 120;

export interface AfterSend {
  /** It went encrypted (Aird to Aird): there is nothing left to do. */
  readonly encrypted: boolean;
  /** Sent at a later time: the next start's Sent pass encrypts it once it's out. */
  readonly scheduled: boolean;
  /** How long Undo is offered, in ms. */
  readonly undoMs: number;
  /** Settles once the server has the submission; rejects when the send failed. */
  readonly done: Promise<unknown>;
}

type Lib = Pick<E2EELib, 'keysRequest' | 'migrationStatus'>;
type Migrations = Readonly<Record<string, { readonly state?: string; readonly progress?: unknown } | undefined>>;

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Mark the `mail` migration to do unless it will run anyway. */
async function markTodo(lib: Lib): Promise<void> {
  const { migrations } = await lib.keysRequest<{ migrations: Migrations }>('GET', '/api/keys/migrations');
  const known = migrations['mail'];
  if (known && known.state !== 'done') return;
  await lib.keysRequest('PUT', '/api/keys/migrations/mail', { state: 'todo', progress: known?.progress ?? null });
}

/**
 * Make sure the `mail` migration runs at the next start, in case this tab
 * closes before the copy is encrypted. A migration round going in this tab
 * read the states before this and may end by marking Mail done, so it is
 * marked again once that round is over. (lib/e2ee's `runMigrations({again})`
 * isn't used: it runs now, inside the undo window where the copy is left
 * alone, and from the start, which would redo "existing mail".)
 */
export async function queueAgain(lib: Lib): Promise<void> {
  await markTodo(lib);
  if (!lib.migrationStatus.value.running) return;
  for (let tries = 0; tries < RUN_TRIES && lib.migrationStatus.value.running; tries += 1) await pause(RUN_WAIT_MS);
  await markTodo(lib);
}

/** The current key while the switch is on, or null. */
async function myPublicKey(lib: Lib): Promise<string | null> {
  const state = await getState(lib);
  if (state.state !== 'on') return null;
  return state.keys.find((item) => item.fp === state.fp)?.publicKey ?? null;
}

/** After a send from the person's own mailbox: encrypt its Sent copy once Undo is over. */
export async function encryptSentCopy(account: string, emailId: string, send: AfterSend): Promise<void> {
  if (send.encrypted || !ownAccount(account)) return;
  const lib = await keysOn();
  if (!lib) return;
  const key = await myPublicKey(lib);
  if (!key) return;
  // Not waited for: it may wait out a migration run going now.
  void queueAgain(lib).catch(() => undefined);
  if (send.scheduled) return;
  waitingSent.add(emailId);
  try {
    await send.done;
    await pause(Math.max(send.undoMs, MIN_UNDO_MS) + MARGIN_MS);
    const email = await listed(account, emailId);
    // Undone (a draft again) or gone: nothing to encrypt.
    if (!email || skip(email)) return;
    await reseal(account, email, key, await followUps(account));
  } finally {
    waitingSent.delete(emailId);
  }
}
