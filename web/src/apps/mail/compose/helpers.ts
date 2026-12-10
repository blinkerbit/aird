// The composer's working parts that have no screen: who it's from, uploads,
// copying files when From moves to another account, marking (or filing) the
// message answered, remembering recipients, the send-later presets and the
// keys the composer answers to.
import { getEngine } from '@engine';
import type { Me } from '@contracts/wire.generated';
import { getSetting, setSetting, t } from '@shell';
import { addDays, dayOfWeek, localTimeZone, toInstant, todayIn, type PlainDate } from '@lib/time';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { applyUpdates, type Done } from '../data/mutate';
import { KEYWORD, type Email, type Identity } from '../data/types';
import type { ComposeMode } from '../state/compose-route';
import type { InlineImage } from './body';
import { addressedIdentity, baseAddress, parseRecipients, plusTag, withPlusTag, type Part, type Recipient } from './model';
import type { Upload } from './prepare';

const RECENT_MAX = 200;

/** Ways of writing that answer another message (it gets marked answered or forwarded). */
export const ANSWERING: ReadonlySet<ComposeMode> = new Set<ComposeMode>(['reply', 'replyAll', 'forward', 'attach', 'redirect']);
/** Ways of writing that reply to the message they start from. */
export const REPLYING: ReadonlySet<ComposeMode> = new Set<ComposeMode>(['reply', 'replyAll', 'forward', 'attach']);

/** Put these people first in the suggestions next time. */
export function rememberRecipients(list: readonly Recipient[]): void {
  const recent = getSetting<readonly Recipient[]>('mail.recent_recipients') ?? [];
  const fresh = new Set(list.map((item) => item.email.toLowerCase()));
  void setSetting('mail.recent_recipients', [...list, ...recent.filter((item) => !fresh.has(item.email.toLowerCase()))].slice(0, RECENT_MAX));
}

export const asRecipient = (item: { readonly name?: string | null; readonly email: string }): Recipient => ({ ...(item.name ? { name: item.name } : {}), email: item.email });

/** Who it's from: the identity (with its +tag), else my own address. */
export function fromFor(identity: Identity | null, me: Me | null, tag: string | null): Recipient {
  if (!identity) return { email: me?.mail.primary ?? '' };
  return { ...(identity.name ? { name: identity.name } : {}), email: withPlusTag(identity.email ?? '', tag) };
}

/** In a shared mailbox set to "on behalf of", I'm the sender of mail from the shared address. */
export function onBehalfOf(account: MailAccount | undefined, from: Recipient, me: Me | null): Recipient | null {
  const mine = me?.mail.primary;
  if (!account || account.isPersonal || !mine || mine.toLowerCase() === from.email.toLowerCase()) return null;
  if ((getSetting<Readonly<Record<string, string>>>('mail.send_mode') ?? {})[account.id] !== 'behalf') return null;
  const name = me?.user.displayName;
  return { email: mine, ...(name ? { name } : {}) };
}

/** Uploaded attachments as message parts (ones still uploading, or going as links, are left out). */
export function uploadParts(uploads: readonly Upload[]): Part[] {
  return uploads.flatMap((item) => (item.blobId && !item.asLink ? [{ blobId: item.blobId, type: item.type, name: item.name, size: item.size, ...(item.cid ? { cid: item.cid } : {}) }] : []));
}

export const domainsOf = (identities: readonly Identity[]): Set<string> => new Set(identities.map((item) => (item.email ?? '').split('@')[1]?.toLowerCase() ?? '').filter(Boolean));

export type SetUploads = (update: (old: readonly Upload[]) => readonly Upload[]) => void;

/** Upload one file, showing its progress in the list; `onDone` gets the finished row. */
export function startUpload(account: string, file: File, setUploads: SetUploads, onDone: (item: Upload) => void, asLink = false): void {
  const key = crypto.randomUUID();
  const controller = new AbortController();
  const patch = (part: Partial<Upload> | ((item: Upload) => Partial<Upload>)) => setUploads((old) => old.map((item) => (item.key === key ? { ...item, ...(typeof part === 'function' ? part(item) : part) } : item)));
  const row: Upload = { key, name: file.name, type: file.type || 'application/octet-stream', size: file.size, blobId: null, progress: 0, error: null, abort: () => controller.abort(), ...(asLink ? { asLink: true } : {}) };
  setUploads((old) => [...old, row]);
  getEngine()
    .upload(account, file, { signal: controller.signal, onProgress: (loaded, all) => patch((item) => ({ progress: all ? loaded / all : item.progress })) })
    .then(
      (result) => {
        patch((item) => ({ blobId: result.blobId, type: result.type || item.type, progress: 1 }));
        onDone({ ...row, blobId: result.blobId, type: result.type || row.type, progress: 1 });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) patch({ error: error instanceof Error ? error.message : t('mail.compose.uploadFailed') });
      },
    );
}

/** Copy files into another account (From moved to it); old blob id → new one. */
export async function copyBlobs(from: string, to: string, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length || from === to) return new Map();
  const [result] = await getEngine().jmap([['Blob/copy', { fromAccountId: from, accountId: to, blobIds: unique }]]);
  return new Map(Object.entries((result?.copied ?? {}) as Readonly<Record<string, string>>));
}

/** Rows and pictures with their blobs moved to the other account; a file that didn't copy says so. */
export function movedFiles(uploads: readonly Upload[], images: ReadonlyMap<string, InlineImage>, copied: ReadonlyMap<string, string>): { uploads: Upload[]; images: Map<string, InlineImage> } {
  const moved = uploads.map((item) => {
    if (!item.blobId) return item;
    const blobId = copied.get(item.blobId);
    return blobId ? { ...item, blobId } : { ...item, blobId: null, progress: 0, error: t('mail.compose.copyFailed') };
  });
  const pictures = new Map<string, InlineImage>();
  for (const [url, image] of images) {
    const blobId = copied.get(image.blobId);
    if (blobId) pictures.set(url, { ...image, blobId });
  }
  return { uploads: moved, images: pictures };
}

/** Where an original goes once answered: the folder picked while writing, else Archive when the settings say so. */
function moveOf(original: Email, set: MailboxSet | undefined, replying: boolean, fileIn: string | null): Record<string, unknown> {
  const inbox = set?.byRole.get('inbox')?.id;
  const inInbox = !!inbox && !!original.mailboxIds?.[inbox];
  if (fileIn) return { [`mailboxIds/${fileIn}`]: true, ...(inInbox && inbox !== fileIn ? { [`mailboxIds/${inbox}`]: null } : {}) };
  const archive = set?.byRole.get('archive')?.id;
  if (!replying || !inInbox || !archive || !getSetting<boolean>('mail.archive_on_reply')) return {};
  return { [`mailboxIds/${inbox}`]: null, [`mailboxIds/${archive}`]: true };
}

/**
 * After replying or forwarding: mark the originals answered or forwarded, read
 * or archived as the settings say, or filed in the folder picked while writing.
 * Returns the change, so Undo send can take it back.
 */
export function markOriginals(account: string, set: MailboxSet | undefined, mode: ComposeMode | undefined, originals: readonly Email[], label: string, fileIn: string | null): Done | null {
  if (!originals.length || !mode || !ANSWERING.has(mode)) return null;
  const replying = mode === 'reply' || mode === 'replyAll';
  const read = replying && getSetting<boolean>('mail.mark_read_on_reply') === true;
  const update = new Map<string, Record<string, unknown>>();
  for (const original of originals) {
    update.set(original.id, {
      [`keywords/${replying ? KEYWORD.answered : KEYWORD.forwarded}`]: true,
      ...(read ? { [`keywords/${KEYWORD.seen}`]: true } : {}),
      ...moveOf(original, set, replying, fileIn),
    });
  }
  return applyUpdates(account, update, label);
}

/** Identities kept for replies (not offered for new mail), by account. */
export function replyOnlyIds(account: string): ReadonlySet<string> {
  return new Set((getSetting<Readonly<Record<string, readonly string[]>>>('mail.reply_only') ?? {})[account] ?? []);
}

export interface FromPick {
  readonly identity: Identity | null;
  readonly tag: string | null;
}

/**
 * Who a message goes out from. A continued draft keeps its From (and +tag); a
 * reply or forward goes from the address the message was sent to; anything
 * else from the account's first address that isn't kept for replies.
 */
export function chooseFrom(identities: readonly Identity[], input: { readonly fromEmail: string | null; readonly original: Email | null; readonly mode: ComposeMode; readonly replyOnly: ReadonlySet<string>; readonly deliveredTo: readonly string[] }): FromPick {
  const email = (identity: Identity) => (identity.email ?? '').toLowerCase();
  if (input.fromEmail) {
    const wanted = input.fromEmail.toLowerCase();
    const exact = identities.find((identity) => email(identity) === wanted);
    if (exact) return { identity: exact, tag: null };
    const tagged = identities.find((identity) => email(identity) === baseAddress(wanted));
    if (tagged) return { identity: tagged, tag: plusTag(input.fromEmail) };
  }
  if (input.original && REPLYING.has(input.mode)) {
    const addressed = addressedIdentity(identities, input.original, input.deliveredTo);
    if (addressed) return addressed;
  }
  return { identity: identities.find((identity) => !input.replyOnly.has(identity.id)) ?? identities[0] ?? null, tag: null };
}

export interface LaterPreset {
  readonly id: string;
  readonly label: string;
  readonly at: number;
}

/** Send-later presets: what's left of today, tomorrow morning and afternoon, and Monday morning. */
export function sendPresets(now = Date.now(), zone = localTimeZone()): LaterPreset[] {
  const today = todayIn(zone, now);
  const at = (date: PlainDate, hour: number) => toInstant(date, { hour, minute: 0 }, zone);
  // Half an hour away at least: anything sooner is "send now" with extra steps.
  const ahead = (time: number) => time - now > 30 * 60_000;
  const out: LaterPreset[] = [];
  const today8 = at(today, 8);
  const today13 = at(today, 13);
  const today18 = at(today, 18);
  if (ahead(today8)) out.push({ id: 'thisMorning', label: t('mail.later.thisMorning'), at: today8 });
  if (ahead(today13)) out.push({ id: 'thisAfternoon', label: t('mail.later.thisAfternoon'), at: today13 });
  if (ahead(today18)) out.push({ id: 'thisEvening', label: t('mail.later.thisEvening'), at: today18 });
  const tomorrow = addDays(today, 1);
  out.push({ id: 'tomorrowMorning', label: t('mail.later.tomorrowMorning'), at: at(tomorrow, 8) });
  out.push({ id: 'tomorrowAfternoon', label: t('mail.later.tomorrowAfternoon'), at: at(tomorrow, 13) });
  const toMonday = (8 - dayOfWeek(today)) % 7 || 7;
  // When tomorrow is Monday, "tomorrow morning" says it already.
  if (toMonday > 1) out.push({ id: 'monday', label: t('mail.later.monday'), at: at(addDays(today, toMonday), 8) });
  return out;
}

export interface ComposerKeys {
  readonly send: () => void;
  readonly close: () => void;
  readonly save: () => void;
}

/** Ctrl/⌘+Enter sends, Ctrl/⌘+S saves and Escape closes, unless something inside (the editor, a menu) took the key. */
export function composerKeys(event: KeyboardEvent, keys: ComposerKeys): void {
  if (event.defaultPrevented) return;
  const mod = event.ctrlKey || event.metaKey;
  if (event.key === 'Enter' && mod) {
    event.preventDefault();
    keys.send();
  } else if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
    event.preventDefault();
    keys.save();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    keys.close();
  }
}

/** Formatting a switch to plain text would lose: pictures, tables, links, lists, styles. */
export function hasFormatting(html: string): boolean {
  return /<(?:img|table|a\s|strong|b>|em>|i>|u>|s>|ul|ol|h[1-6]|blockquote|pre|mark|span\s[^>]*style)/i.test(html);
}

/** A template's recipients, written as text ("Ana Lima <ana@x.org>, ravi@y.org"). */
export function recipientsOf(text: string): Recipient[] {
  return parseRecipients(text);
}

/** The +tags used before, newest first, for suggestions. */
export function knownTags(identity: Identity | null, original: Email | null): string[] {
  const used = getSetting<readonly string[]>('mail.plus_tags') ?? [];
  const addressed = original ? [...(original.to ?? []), ...(original.cc ?? [])].map((item) => item.email) : [];
  const base = baseAddress(identity?.email ?? '');
  const fromOriginal = addressed.filter((email) => baseAddress(email) === base).map(plusTag);
  return [...new Set([...fromOriginal, ...used].filter((tag): tag is string => !!tag))].slice(0, 8);
}

export function rememberTag(tag: string): void {
  const used = getSetting<readonly string[]>('mail.plus_tags') ?? [];
  void setSetting('mail.plus_tags', [tag, ...used.filter((item) => item !== tag)].slice(0, 20));
}
