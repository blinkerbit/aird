// Mail as a reference kind (docs/references-plan.md: ">>" for an email). The
// suggestions search with Mail's own search (every account, Junk and Trash
// left out); the sign alone lists recent mail. A pick gets a short name from
// the server's registry (an email is the person's own: only they, people who
// can reach its shared mailbox, and people it was shared with can open it).
//
// "Let people here see it?" makes a read-only copy: from, to, date, subject,
// the body and the attachments (each up to 25 MB, copied; bigger ones are
// listed only). The peek and the large view load from ./refs-views.
import type { RefOption, ResolvedRef } from '@contracts/refs';
import { getEngine } from '@engine';
import { serverName } from '@lib/refs/api';
import type { FullKindDef } from '@lib/refs/registry';
import { formatInstant } from '@lib/time';
import { getSetting, t } from '@shell';
import { loadBody } from './data/bodies';
import type { MailboxSet } from './data/mailboxes';
import type { Email, EmailAddress, EmailBodyPart } from './data/types';
import { cleanHtml } from './reader/sanitize';
import { mailAccounts, searchPlan } from './search';
import type { MailTagDef } from './settings/defs';
import { mailboxSets } from './state/context';
import { messageUrl } from './state/route';

const MAIL = 'urn:ietf:params:jmap:mail';
/** What a suggestion shows. */
export const OPTION_PROPS = ['id', 'subject', 'from', 'receivedAt', 'preview', 'mailboxIds'] as const;
/** Attachments up to this are copied into a share (the server's limit); bigger ones stay with the owner. */
export const COPY_LIMIT = 25 * 1024 * 1024;
/** What one POST /api/refs/shares may carry in files (base64 grows by a third; the body limit is 16 MB). */
export const POST_FILES_BUDGET = 11 * 1024 * 1024;

/** "Ben · 12 Mar": who sent it and when, to tell two mails apart. */
export function optionSubtitle(email: Pick<Email, 'from' | 'receivedAt'>): string {
  const from = email.from?.[0];
  const who = from?.name?.trim() || from?.email || '';
  const at = email.receivedAt ? Date.parse(email.receivedAt) : Number.NaN;
  const when = Number.isFinite(at) ? formatInstant(at, { dateStyle: 'medium' }) : '';
  return [who, when].filter(Boolean).join(' · ');
}

/** One mail as a suggestion; a shared mailbox's mail carries its account. */
export function mailOption(account: string, primary: string, email: Email): RefOption {
  return {
    kind: 'mail',
    id: email.id,
    ...(account && account !== primary ? { accountId: account } : {}),
    title: email.subject?.trim() || t('mail.list.noSubject'),
    subtitle: optionSubtitle(email),
    icon: 'mail',
    personal: true,
  };
}

/** Recent mail: the primary account, newest first, not Junk, Trash or Drafts. */
function recentFilter(set: MailboxSet | undefined): Record<string, unknown> | null {
  const skip = ['junk', 'trash', 'drafts'].map((role) => set?.byRole.get(role)?.id).filter((id): id is string => !!id);
  return skip.length ? { inMailboxOtherThan: skip } : null;
}

/** Mail for the suggestions: what's typed searched as in Mail, or recent mail for the sign alone. */
export async function searchMail(text: string, limit: number, signal: AbortSignal): Promise<RefOption[]> {
  const engine = getEngine();
  const session = await engine.jmapSession();
  const primary = session.primaryAccounts[MAIL] ?? '';
  const accounts = mailAccounts(session);
  if (!accounts.length || signal.aborted) return [];
  const raw = text.trim();
  const sets = mailboxSets.value;
  const asks = raw
    ? searchPlan(raw, accounts, getSetting<readonly MailTagDef[]>('mail.tags') ?? [], sets)
    : [{ account: primary || (accounts[0] ?? ''), filter: recentFilter(sets.get(primary || (accounts[0] ?? ''))) }];
  const calls = asks.flatMap(({ account: accountId, filter }, index) => [
    ['Email/query', { accountId, ...(filter ? { filter } : {}), sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: !raw, limit }] as const,
    ['Email/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: OPTION_PROPS }] as const,
  ]);
  const answers = await engine.jmap(calls);
  if (signal.aborted) return [];
  const found = asks.flatMap(({ account }, index) => ((answers[index * 2 + 1]?.list as readonly Email[] | undefined) ?? []).map((email) => ({ account, email })));
  found.sort((a, b) => Date.parse(b.email.receivedAt ?? '') - Date.parse(a.email.receivedAt ?? '') || 0);
  return found.slice(0, limit).map(({ account, email }) => mailOption(account, primary, email));
}

/** Which account and message a resolved mail reference is (its own account, or the owner's primary one). */
export async function whereIs(item: Pick<ResolvedRef, 'entity'>): Promise<{ account: string; id: string } | null> {
  const id = item.entity?.id ?? '';
  if (!id) return null;
  if (item.entity?.accountId) return { account: item.entity.accountId, id };
  const session = await getEngine().jmapSession();
  const account = session.primaryAccounts[MAIL] ?? '';
  return account ? { account, id } : null;
}

/** Where the option's mail is (its account, or the primary one). */
async function optionWhere(option: RefOption): Promise<{ account: string; id: string }> {
  if (option.accountId) return { account: option.accountId, id: option.id };
  const session = await getEngine().jmapSession();
  return { account: session.primaryAccounts[MAIL] ?? '', id: option.id };
}

const SNAPSHOT_PROPS = ['id', 'from', 'to', 'cc', 'subject', 'receivedAt', 'sentAt', 'attachments'] as const;

const person = (address: EmailAddress) => ({ ...(address.name ? { name: address.name } : {}), email: address.email });

/** The attachments a share lists (not the pictures the body shows inline). */
export function sharedParts(email: Pick<Email, 'attachments'>): EmailBodyPart[] {
  return (email.attachments ?? []).filter((part) => !!part.blobId && !(part.cid && (part.disposition ?? '').toLowerCase() === 'inline'));
}

async function readEmail(option: RefOption): Promise<{ account: string; email: Email }> {
  const { account, id } = await optionWhere(option);
  const [answer] = await getEngine().jmap([['Email/get', { accountId: account, ids: [id], properties: SNAPSHOT_PROPS, bodyProperties: ['partId', 'blobId', 'size', 'name', 'type', 'disposition', 'cid'] }]]);
  const email = ((answer?.list as readonly Email[] | undefined) ?? [])[0];
  if (!email) throw new Error('gone');
  return { account, email };
}

/** The read-only copy "Let people here see it?" shares (the server keeps the fields it knows, within limits). */
export async function mailSnapshot(option: RefOption): Promise<Record<string, unknown>> {
  const { account, email } = await readEmail(option);
  const body = await loadBody(account, email.id);
  // Remote pictures stay out (the copy never calls out); its viewer cleans it again.
  const cleaned = cleanHtml(body.html, { images: { kind: 'block' }, inline: () => null });
  return {
    from: (email.from ?? []).map(person),
    to: (email.to ?? []).map(person),
    cc: (email.cc ?? []).map(person),
    date: email.sentAt ?? email.receivedAt ?? '',
    subject: email.subject ?? '',
    html: cleaned.css ? `<style>${cleaned.css}</style>${cleaned.html}` : cleaned.html,
    text: body.text,
    attachments: sharedParts(email).map((part) => ({ name: part.name || 'attachment', size: part.size ?? 0, type: part.type || 'application/octet-stream' })),
  };
}

function base64(bytes: Uint8Array): string {
  let out = '';
  for (let at = 0; at < bytes.length; at += 0x8000) out += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(out);
}

async function download(account: string, part: EmailBodyPart): Promise<Blob> {
  return getEngine().download(account, part.blobId ?? '', part.name || 'attachment', part.type || 'application/octet-stream');
}

/**
 * The attachments for one POST /api/refs/shares (`files`), in the snapshot's
 * order: each up to 25 MB, as many as the request can carry. Mail's own
 * composer sends each with a PUT instead (copyAttachments), so none is left out.
 */
export async function mailShareFiles(option: RefOption): Promise<readonly { index: number; data: string }[]> {
  const { account, email } = await readEmail(option);
  const out: { index: number; data: string }[] = [];
  let left = POST_FILES_BUDGET;
  const parts = sharedParts(email);
  for (const [index, part] of parts.entries()) {
    const size = part.size ?? 0;
    if (size > COPY_LIMIT || size > left) continue;
    const blob = await download(account, part);
    out.push({ index, data: base64(new Uint8Array(await blob.arrayBuffer())) });
    left -= size;
  }
  return out;
}

/** After the share is made: every attachment up to 25 MB, one PUT each. Returns how many went. */
export async function copyAttachments(option: RefOption, shareId: string): Promise<number> {
  const { account, email } = await readEmail(option);
  let copied = 0;
  for (const [index, part] of sharedParts(email).entries()) {
    if ((part.size ?? 0) > COPY_LIMIT) continue;
    const blob = await download(account, part);
    await getEngine().http.request(`/api/refs/shares/${encodeURIComponent(shareId)}/files/${index}`, { method: 'PUT', body: blob, headers: { 'Content-Type': 'application/octet-stream' }, expect: 'none', timeoutMs: 0 });
    copied += 1;
  }
  return copied;
}

const views = () => import('./refs-views');

export const mailKind: FullKindDef = {
  kind: 'mail',
  icon: 'mail',
  label: 'mail.ref.kind',
  search: (text, { limit, signal }) => searchMail(text, limit, signal),
  name: (option) => serverName(option),
  peek: () => views().then((module) => ({ default: module.MailPeek })),
  view: () => views().then((module) => ({ default: module.MailView })),
  href: (item) => item.entity?.url ?? (item.entity?.id ? messageUrl(item.entity.accountId ?? '', item.entity.id) : '/mail'),
  snapshot: mailSnapshot,
  shareFiles: mailShareFiles,
};

const kinds: readonly FullKindDef[] = [mailKind];
export default kinds;
