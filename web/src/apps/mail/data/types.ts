// JMAP mail objects as Mail reads them (RFC 8621, plus Stalwart's extras). The
// engine stores records as plain data; these types say which properties Mail
// asks for and how it reads them. Every property is optional because a record
// may hold only the properties one query asked for.
import type { DataRecord, Where } from '@engine';

export interface EmailAddress {
  readonly name?: string | null;
  readonly email: string;
}

export interface EmailBodyPart {
  readonly partId?: string | null;
  readonly blobId?: string | null;
  readonly size?: number;
  readonly name?: string | null;
  readonly type?: string;
  readonly charset?: string | null;
  readonly disposition?: string | null;
  readonly cid?: string | null;
  readonly language?: readonly string[] | null;
  readonly location?: string | null;
  readonly subParts?: readonly EmailBodyPart[] | null;
}

export interface EmailBodyValue {
  readonly value: string;
  readonly isEncodingProblem?: boolean;
  readonly isTruncated?: boolean;
}

export interface EmailHeader {
  readonly name: string;
  readonly value: string;
}

export type Flags = Readonly<Record<string, boolean>>;

export type Email = DataRecord & {
  readonly blobId?: string;
  readonly threadId?: string;
  readonly mailboxIds?: Flags;
  readonly keywords?: Flags;
  readonly size?: number;
  readonly receivedAt?: string;
  readonly sentAt?: string | null;
  readonly messageId?: readonly string[] | null;
  readonly inReplyTo?: readonly string[] | null;
  readonly references?: readonly string[] | null;
  readonly sender?: readonly EmailAddress[] | null;
  readonly from?: readonly EmailAddress[] | null;
  readonly to?: readonly EmailAddress[] | null;
  readonly cc?: readonly EmailAddress[] | null;
  readonly bcc?: readonly EmailAddress[] | null;
  readonly replyTo?: readonly EmailAddress[] | null;
  readonly subject?: string | null;
  readonly preview?: string;
  readonly hasAttachment?: boolean;
  readonly textBody?: readonly EmailBodyPart[];
  readonly htmlBody?: readonly EmailBodyPart[];
  readonly attachments?: readonly EmailBodyPart[];
  readonly bodyValues?: Readonly<Record<string, EmailBodyValue>>;
  readonly headers?: readonly EmailHeader[];
};

export type MailboxRole =
  | 'inbox'
  | 'drafts'
  | 'sent'
  | 'trash'
  | 'junk'
  | 'archive'
  | 'important'
  | 'memos'
  | 'scheduled'
  | 'snoozed'
  | 'all'
  | 'flagged'
  | 'subscribed';

export interface MailboxRights {
  readonly mayReadItems?: boolean;
  readonly mayAddItems?: boolean;
  readonly mayRemoveItems?: boolean;
  readonly maySetSeen?: boolean;
  readonly maySetKeywords?: boolean;
  readonly mayCreateChild?: boolean;
  readonly mayRename?: boolean;
  readonly mayDelete?: boolean;
  readonly maySubmit?: boolean;
}

export type Mailbox = DataRecord & {
  readonly name?: string;
  readonly parentId?: string | null;
  readonly role?: MailboxRole | null;
  readonly sortOrder?: number;
  readonly totalEmails?: number;
  readonly unreadEmails?: number;
  readonly totalThreads?: number;
  readonly unreadThreads?: number;
  readonly myRights?: MailboxRights;
  readonly isSubscribed?: boolean;
  readonly shareWith?: Readonly<Record<string, Readonly<Record<string, boolean>>>> | null;
};

export type Thread = DataRecord & { readonly emailIds?: readonly string[] };

export type Identity = DataRecord & {
  readonly name?: string;
  readonly email?: string;
  readonly replyTo?: readonly EmailAddress[] | null;
  readonly bcc?: readonly EmailAddress[] | null;
  readonly textSignature?: string;
  readonly htmlSignature?: string;
  readonly mayDelete?: boolean;
};

export interface Envelope {
  readonly mailFrom: { readonly email: string; readonly parameters?: Readonly<Record<string, string | null>> | null };
  readonly rcptTo: readonly { readonly email: string; readonly parameters?: Readonly<Record<string, string | null>> | null }[];
}

export type EmailSubmission = DataRecord & {
  readonly identityId?: string;
  readonly emailId?: string;
  readonly threadId?: string;
  readonly envelope?: Envelope | null;
  readonly sendAt?: string;
  readonly undoStatus?: 'pending' | 'final' | 'canceled';
};

/** Where the records of one type live, for one account. */
export function whereOf(account: string, type: 'Email' | 'Mailbox' | 'Thread' | 'Identity' | 'EmailSubmission'): Where {
  return { source: 'jmap', account, type };
}

export const KEYWORD = {
  seen: '$seen',
  flagged: '$flagged',
  answered: '$answered',
  forwarded: '$forwarded',
  draft: '$draft',
  pinned: '$pinned',
  junk: '$junk',
  notJunk: '$notjunk',
  phishing: '$phishing',
  important: '$important',
  imported: '$imported',
  muted: '$muted',
  followUp: '$followup',
  mdnSent: '$mdnsent',
  /** Set when snoozing; still there when the timer brings the mail back, so the list can float it to the top. */
  wasSnoozed: '$wassnoozed',
} as const;

/** A folder a message left for Trash ("$aird.from.<mailbox id>"), so Restore can put it back. */
export const ORIGIN_PREFIX = '$aird.from.';

/** Aird's own notes on a message ("$aird.…") are never tags either. */
class SystemKeywords extends Set<string> {
  override has(keyword: string): boolean {
    return super.has(keyword) || keyword.startsWith('$aird.');
  }
}

/** Keywords that are state, not tags. Everything else on a message is a tag (but Aird's own "$aird." notes). */
export const SYSTEM_KEYWORDS: ReadonlySet<string> = new SystemKeywords([
  ...Object.values(KEYWORD),
  '$recent',
  '$hasattachment',
  '$hasnoattachment',
  '$autosent',
  '$canunsubscribe',
  '$unsubscribed',
  '$notify',
  '$hasmemo',
  '$memo',
  '$submitted',
  '$deleted',
  '$snoozed',
]);

export const has = (flags: Flags | undefined, key: string): boolean => flags?.[key] === true;

/**
 * Automatic tags Aird's server puts on mail delivered to your own mailbox
 * ("$aird-newsletter", aird/next/mail/autotags.py): yours only, shown as
 * quiet ✦ chips (left off when Profile → Tags hides automatic tags).
 */
export const AUTO_KEYWORD_PREFIX = '$aird-';
export const AUTO_MAIL_KEYS = ['newsletter', 'invite', 'mentions-me'] as const;
export type AutoMailKey = (typeof AUTO_MAIL_KEYS)[number];

/** The automatic tag a keyword is ("$aird-invite" → "invite"), or null. */
export function autoKeyOf(keyword: string): AutoMailKey | null {
  const lower = keyword.toLowerCase();
  if (!lower.startsWith(AUTO_KEYWORD_PREFIX)) return null;
  const key = lower.slice(AUTO_KEYWORD_PREFIX.length);
  return (AUTO_MAIL_KEYS as readonly string[]).includes(key) ? (key as AutoMailKey) : null;
}

export const autoKeyword = (key: AutoMailKey): string => `${AUTO_KEYWORD_PREFIX}${key}`;

/** The header Aird writes for @mentions (addresses still in To or Cc when it was sent). */
export const MENTIONS_PROP = 'header:X-Aird-Mentions:asAddresses';

/** It @mentions one of these addresses (lower case): the header, or the server's mark for it. */
export function mentionsMe(email: Pick<Email, 'keywords'>, me: ReadonlySet<string>): boolean {
  if (has(email.keywords, autoKeyword('mentions-me'))) return true;
  const named = (email as unknown as Record<string, unknown>)[MENTIONS_PROP];
  if (!Array.isArray(named)) return false;
  return named.some((address: unknown) => {
    const value = (address as { email?: unknown } | null)?.email;
    return typeof value === 'string' && me.has(value.trim().toLowerCase());
  });
}
