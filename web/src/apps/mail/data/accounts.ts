// The person's mail accounts, from the JMAP session: their own, and shared or
// team mailboxes Stalwart lets them reach. Read from the engine's session
// signal, so screens re-render when the session arrives or changes.
import { CAPABILITIES, getEngine } from '@engine';
import type { JmapSession } from '@engine';

export interface MailAccount {
  readonly id: string;
  readonly name: string;
  readonly isPersonal: boolean;
  readonly isReadOnly: boolean;
  readonly isPrimary: boolean;
  /** Can send mail (has the submission capability). */
  readonly canSubmit: boolean;
  readonly maxMailboxDepth: number | null;
  readonly maxSizeAttachmentsPerEmail: number | null;
  /** Longest delay the server says it will hold a message (seconds), 0 without FUTURERELEASE. */
  readonly maxDelayedSend: number;
}

/** Stalwart's SMTP queue refuses holds over 7 days whatever the session says (day-one finding). */
export const MAX_SERVER_HOLD_S = 7 * 24 * 3600;

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function submissionHold(capability: unknown): number {
  if (!capability || typeof capability !== 'object') return 0;
  const record = capability as { maxDelayedSend?: unknown; submissionExtensions?: unknown };
  const extensions = record.submissionExtensions;
  const future = extensions && typeof extensions === 'object' && 'FUTURERELEASE' in extensions;
  const max = num(record.maxDelayedSend) ?? 0;
  return future || max > 0 ? Math.min(max || MAX_SERVER_HOLD_S, MAX_SERVER_HOLD_S) : 0;
}

/** Accounts with mail, the person's own first, then shared ones by name. */
export function mailAccounts(session: JmapSession | null): MailAccount[] {
  if (!session) return [];
  const primary = session.primaryAccounts[CAPABILITIES.mail] ?? null;
  const list: MailAccount[] = [];
  for (const [id, account] of Object.entries(session.accounts)) {
    const mail = account.accountCapabilities[CAPABILITIES.mail];
    if (!mail) continue;
    const mailCaps = mail as { maxMailboxDepth?: unknown; maxSizeAttachmentsPerEmail?: unknown };
    const submission = account.accountCapabilities[CAPABILITIES.submission];
    list.push({
      id,
      name: account.name,
      isPersonal: account.isPersonal,
      isReadOnly: account.isReadOnly,
      isPrimary: id === primary,
      canSubmit: !!submission && !account.isReadOnly,
      maxMailboxDepth: num(mailCaps.maxMailboxDepth),
      maxSizeAttachmentsPerEmail: num(mailCaps.maxSizeAttachmentsPerEmail),
      maxDelayedSend: submissionHold(submission),
    });
  }
  return list.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || Number(b.isPersonal) - Number(a.isPersonal) || a.name.localeCompare(b.name));
}

/** The gateway's limits (upload size and the like), or null before the session is known. */
export function gatewayLimits(session: JmapSession | null): { maxSizeUpload: number; maxSizeRequest: number } | null {
  const limits = session?.capabilities[CAPABILITIES.gateway] as { maxSizeUpload?: unknown; maxSizeRequest?: unknown } | undefined;
  if (!limits) return null;
  return { maxSizeUpload: num(limits.maxSizeUpload) ?? 50_000_000, maxSizeRequest: num(limits.maxSizeRequest) ?? 10_000_000 };
}

/** The session as the page knows it (subscribes the component). */
export function useSession(): JmapSession | null {
  return getEngine().session.value;
}

export function useMailAccounts(): { readonly accounts: readonly MailAccount[]; readonly primary: MailAccount | null; readonly session: JmapSession | null } {
  const session = useSession();
  const accounts = mailAccounts(session);
  return { accounts, primary: accounts.find((account) => account.isPrimary) ?? accounts[0] ?? null, session };
}

// The request in flight or done, for the engine that made it (a new engine, as
// after signing in again, asks again).
let asked: { readonly engine: object; readonly done: Promise<unknown> } | null = null;

/** Make sure the session is loaded (the engine fetches it on first use). */
export function loadSession(): Promise<unknown> {
  const engine = getEngine();
  if (asked?.engine !== engine) {
    const done = engine.jmapSession().catch((error: unknown) => {
      if (asked?.done === done) asked = null;
      throw error;
    });
    asked = { engine, done };
  }
  return asked.done;
}
