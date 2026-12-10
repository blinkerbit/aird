// Saving drafts and sending. Drafts are JMAP emails (immutable), so each save
// creates the new version and then deletes the old one, one save at a time.
// Sending submits the saved draft: with Stalwart holding it for the undo
// seconds (FUTURERELEASE) so closing the tab can't lose it, or held in the
// outbox when the server can't hold. Send later goes to Stalwart for up to 7
// days and to Aird's timer queue beyond that.
import { getEngine, type ChangeHandle } from '@engine';
import type { Timer } from '@contracts/wire.generated';
import { MAX_SERVER_HOLD_S } from '../data/accounts';
import { KEYWORD, whereOf, type Email, type EmailAddress } from '../data/types';
import { emailObject, envelopeRecipients, type Draft, type Recipient } from './model';

export interface Boxes {
  readonly drafts: string;
  readonly sent: string | null;
}

/** Saves one composer's draft, newest version wins, old versions deleted. */
export class DraftSaver {
  #account: string;
  #boxes: Boxes;
  #id: string | null;
  /** The draft the composer started from: the first save replaces it. */
  readonly #first: string | null;
  #discarding: Promise<ChangeHandle | null> | null = null;
  /** Saves one after another, each resolving to the draft id it leaves (made on first use). */
  #chain: Promise<string | null> | null = null;
  #version = 0;

  constructor(account: string, boxes: Boxes, existingId: string | null) {
    this.#account = account;
    this.#boxes = boxes;
    this.#id = existingId;
    this.#first = existingId;
  }

  get id(): string | null {
    return this.#id;
  }

  /** The account the draft is saved in. */
  get account(): string {
    return this.#account;
  }

  /** The saves so far; before the first, the draft the composer started from. */
  #saves(): Promise<string | null> {
    this.#chain ??= Promise.resolve(this.#first);
    return this.#chain;
  }

  /** Save this version (after any save in progress); resolves to the draft's server id. */
  save(draft: Draft, label: string): Promise<string | null> {
    const version = (this.#version += 1);
    const run = async (previous: string | null): Promise<string | null> => {
      // A newer save queued behind this one makes this one pointless.
      if (version !== this.#version) return previous;
      const engine = getEngine();
      const handle = engine.change({
        ...whereOf(this.#account, 'Email'),
        create: { draft: emailObject(draft, this.#boxes.drafts, { [KEYWORD.draft]: true, [KEYWORD.seen]: true }) },
        label,
      });
      const outcome = await handle.done;
      const id = outcome.created.draft ?? null;
      if (previous && previous !== id) engine.change({ ...whereOf(this.#account, 'Email'), destroy: [previous], label });
      this.#id = id;
      return id;
    };
    const chain = this.#saves().then(run, () => run(this.#id));
    this.#chain = chain;
    return chain;
  }

  /** Wait for saves in progress. */
  settled(): Promise<string | null> {
    return this.#saves().catch(() => this.#id);
  }

  /** Throw the draft away (and any save in progress). Asking again gives the same answer: the draft goes once. */
  discard(label: string): Promise<ChangeHandle | null> {
    this.#discarding ??= this.#throwAway(label);
    return this.#discarding;
  }

  async #throwAway(label: string): Promise<ChangeHandle | null> {
    this.#version += 1;
    const id = await this.settled();
    if (!id) return null;
    this.#id = null;
    return getEngine().change({ ...whereOf(this.#account, 'Email'), destroy: [id], label, holdMs: 6000 });
  }
}

export interface SendRequest {
  readonly account: string;
  readonly identityId: string;
  readonly emailId: string;
  readonly draft: Draft;
  readonly boxes: Boxes;
  /** Seconds to offer Undo (0: none). */
  readonly undoSeconds: number;
  /** Seconds the server will hold a message (0: no FUTURERELEASE). */
  readonly serverHold: number;
  /** Send at this moment (ms) instead of now. */
  readonly sendAt: number | null;
  readonly label: string;
  /** The SMTP sender, when From isn't the identity's own address (a +tag of it). */
  readonly envelopeFrom?: string;
  /** Ask for delivery reports (DSN: NOTIFY on each recipient, RET=HDRS). */
  readonly dsn?: boolean;
  /** Only over verified TLS all the way (REQUIRETLS, RFC 8689). */
  readonly requireTls?: boolean;
  /** More changes to the sent copy: a folder to file it in, tags. */
  readonly file?: Readonly<Record<string, unknown>>;
}

export interface Sent {
  /** Take it back: within the undo seconds (or before a scheduled time), the message returns to Drafts. */
  readonly undo: () => Promise<void>;
  /** Stop waiting out the undo seconds and send it at once (false: it had gone, or there was nothing to skip). */
  readonly sendNow: () => Promise<boolean>;
  /** Settles once the server has the submission (or the timer). */
  readonly done: Promise<unknown>;
  /** The scheduled timer, when Aird's queue sends it. */
  readonly timer: Timer | null;
}

const isoSeconds = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** FUTURERELEASE: the server holds the message until the time asked for, or for the undo seconds when it can. */
function holdParameters(later: number | null, undoSeconds: number, hold: number): Record<string, string> | null {
  if (later !== null) return { HOLDUNTIL: isoSeconds(later) };
  if (undoSeconds > 0 && hold > 0) return { HOLDFOR: String(undoSeconds) };
  return null;
}

type Parameters = Readonly<Record<string, string | null>> | null;

/** The SMTP envelope: the sender with its hold, report and TLS options, and each recipient with its report option. */
export function envelopeOf(draft: Draft, options: { readonly from?: string; readonly hold: Parameters; readonly dsn?: boolean; readonly requireTls?: boolean }): { mailFrom: { email: string; parameters: Parameters }; rcptTo: { email: string; parameters: Parameters }[] } {
  const mailFrom: Record<string, string | null> = { ...options.hold, ...(options.dsn ? { RET: 'HDRS' } : {}), ...(options.requireTls ? { REQUIRETLS: null } : {}) };
  const rcpt = options.dsn ? { NOTIFY: 'SUCCESS,FAILURE,DELAY' } : null;
  return {
    mailFrom: { email: options.from ?? draft.from.email, parameters: Object.keys(mailFrom).length ? mailFrom : null },
    rcptTo: envelopeRecipients(draft).map((email) => ({ email, parameters: rcpt })),
  };
}

function backToDrafts(account: string, emailId: string, boxes: Boxes, label: string): ChangeHandle {
  return getEngine().change({
    ...whereOf(account, 'Email'),
    update: { [emailId]: { [`mailboxIds/${boxes.drafts}`]: true, ...(boxes.sent ? { [`mailboxIds/${boxes.sent}`]: null } : {}), [`keywords/${KEYWORD.draft}`]: true } },
    label,
  });
}

/** Send a saved draft now (with undo) or later. */
export async function sendDraft(request: SendRequest): Promise<Sent> {
  const { account, emailId, boxes, draft } = request;
  const engine = getEngine();
  const later = request.sendAt !== null && request.sendAt - Date.now() > 30_000 ? request.sendAt : null;
  const hold = Math.min(request.serverHold, MAX_SERVER_HOLD_S);

  if (later !== null && (hold <= 0 || (later - Date.now()) / 1000 > hold - 600)) {
    // Beyond what the server holds: Aird's timer queue sends it; it stays a draft until then.
    const timer = await engine.http.post<Timer>('/api/timers', {
      kind: 'mail.send_later',
      dueAt: isoSeconds(later),
      key: `mail.send_later:${account}:${emailId}`,
      payload: { accountId: account, emailId, identityId: request.identityId, sendAt: isoSeconds(later), draftsMailboxId: boxes.drafts, ...(boxes.sent ? { sentMailboxId: boxes.sent } : {}) },
    });
    return { timer, done: Promise.resolve(timer), undo: () => engine.http.del(`/api/timers/${encodeURIComponent(timer.id)}`).then(() => undefined), sendNow: () => Promise.resolve(false) };
  }

  const clientHold = later === null && request.undoSeconds > 0 && hold <= 0 ? request.undoSeconds * 1000 : 0;
  const onSent: Record<string, unknown> = { [`keywords/${KEYWORD.draft}`]: null, [`mailboxIds/${boxes.drafts}`]: null, ...(boxes.sent ? { [`mailboxIds/${boxes.sent}`]: true } : {}), ...request.file };
  const submit = (held: boolean) =>
    engine.change({
      ...whereOf(account, 'EmailSubmission'),
      create: {
        send: {
          identityId: request.identityId,
          emailId,
          envelope: envelopeOf(draft, { from: request.envelopeFrom, hold: held ? holdParameters(later, request.undoSeconds, hold) : null, dsn: request.dsn, requireTls: request.requireTls }),
        },
      },
      args: { onSuccessUpdateEmail: { '#send': onSent } },
      label: request.label,
      ...(held && clientHold ? { holdMs: clientHold } : {}),
    });
  const handle = submit(true);
  let submitted: string | null = null;
  let finished = later !== null || request.undoSeconds <= 0;
  const done = handle.done.then((outcome) => {
    submitted = outcome.created.send ?? null;
    return outcome;
  });
  done.catch(() => undefined);
  if (!finished) setTimeout(() => (finished = true), request.undoSeconds * 1000);
  /** Cancel what's waiting. */
  const cancel = async (): Promise<void> => {
    if (!submitted && (clientHold > 0 || !engine.status.value.online)) {
      // Still in the outbox (held for undo, or waiting for the connection): taken out, it never leaves.
      await handle.undo();
      if (!submitted) return;
    }
    // Held by the server (on its way there at most): cancel the submission. Undoing the change
    // itself would delete the submission record, which doesn't stop it.
    const id = submitted ?? (await done.then((outcome) => outcome.created.send ?? null, () => null));
    if (id) await engine.change({ ...whereOf(account, 'EmailSubmission'), update: { [id]: { undoStatus: 'canceled' } }, label: request.label }).done;
  };
  const undo = async () => {
    await cancel();
    if (submitted) await backToDrafts(account, emailId, boxes, request.label).done;
  };
  const sendNow = async (): Promise<boolean> => {
    if (finished) return false;
    finished = true;
    await cancel();
    await submit(false).done;
    return true;
  };
  return { timer: null, done, undo, sendNow };
}

/** Send a saved message at once (Scheduled's "Send now", after it's taken off the schedule). */
export function sendSavedNow(account: string, emailId: string, identityId: string, boxes: Boxes, label: string): Promise<Sent> {
  return scheduleSaved(account, emailId, identityId, Date.now(), boxes, 0, label);
}

/** Cancel a scheduled send (a held submission or a timer); the message goes back to Drafts. */
export async function cancelScheduled(account: string, emailId: string, boxes: Boxes, submissionId: string | null, timerId: string | null, label: string): Promise<void> {
  const engine = getEngine();
  if (timerId) await engine.http.del(`/api/timers/${encodeURIComponent(timerId)}`);
  if (submissionId) {
    await engine.change({ ...whereOf(account, 'EmailSubmission'), update: { [submissionId]: { undoStatus: 'canceled' } }, label }).done;
    await backToDrafts(account, emailId, boxes, label).done;
  }
}

/** Send a message that is already saved (Drafts or Sent) at a new time: rescheduling. */
export async function scheduleSaved(account: string, emailId: string, identityId: string, sendAt: number, boxes: Boxes, serverHold: number, label: string): Promise<Sent> {
  const [result] = await getEngine().jmap([['Email/get', { accountId: account, ids: [emailId], properties: ['from', 'to', 'cc', 'bcc'] }]]);
  const email = (result?.list as readonly Pick<Email, 'from' | 'to' | 'cc' | 'bcc'>[] | undefined)?.[0];
  if (!email) throw new Error('not found');
  const people = (list: readonly EmailAddress[] | null | undefined): Recipient[] => (list ?? []).map((item) => ({ email: item.email, ...(item.name ? { name: item.name } : {}) }));
  const draft: Draft = {
    from: people(email.from)[0] ?? { email: '' },
    sender: null,
    to: people(email.to),
    cc: people(email.cc),
    bcc: people(email.bcc),
    replyTo: [],
    subject: '',
    html: null,
    text: '',
    attachments: [],
    inReplyTo: [],
    references: [],
    receipt: false,
    priority: 'normal',
  };
  return sendDraft({ account, identityId, emailId, draft, boxes, undoSeconds: 0, serverHold, sendAt, label });
}

/** Remind me if nobody answers by then. */
export async function followUp(account: string, emailId: string, dueAt: number): Promise<Timer> {
  return getEngine().http.post<Timer>('/api/timers', {
    kind: 'mail.follow_up',
    dueAt: isoSeconds(dueAt),
    key: `mail.follow_up:${account}:${emailId}`,
    payload: { accountId: account, emailId, since: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') },
  });
}
