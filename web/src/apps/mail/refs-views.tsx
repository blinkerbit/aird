// An email reference's peek and large view. Your own mail (or one in a
// shared mailbox you can reach) is read from the mail server now: who sent it,
// when, the subject, its first lines, a note when it's in Trash, and Reply;
// the large view is Mail's own reader. Someone else's comes as the read-only
// copy they shared with the place (fetchShare): the same, its body cleaned
// again as received mail is, and the attachments that were copied.
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { RefPeekProps, RefViewProps, ResolvedRef } from '@contracts/refs';
import { getEngine } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { closePeek, closeRefViewer, goneText, openSharedCopy, openSharedFile, type SharedCopy } from '@kit/ref';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { fetchShare, shareFileUrl, type RefShare } from '@lib/refs/api';
import { formatSize } from '@lib/files';
import { formatInstant } from '@lib/time';
import { t, useMe } from '@shell';
import { loadSession, useMailAccounts } from './data/accounts';
import { myAddresses } from './data/identities';
import { MailLoaders } from './data/loaders';
import type { Email, EmailAddress } from './data/types';
import { frameLook } from './reader/MessageBody';
import { MessageFrame } from './reader/frame';
import { Reader } from './reader/Reader';
import { cleanHtml } from './reader/sanitize';
import { whereIs } from './refs';
import { composeValue } from './state/compose-route';
import { mailboxSets, mailView } from './state/context';
import { readRoute } from './state/route';
import { openComposer } from './state/windows';

const PEEK_PROPS = ['id', 'from', 'to', 'cc', 'subject', 'receivedAt', 'sentAt', 'preview', 'mailboxIds', 'hasAttachment'] as const;
/** The first lines a peek shows. */
const PREVIEW_CHARS = 240;

interface Person {
  readonly name?: string | null;
  readonly email: string;
}

/** The copy someone shared (aird/next/refs/shares.py, mail). */
export interface MailSnapshot {
  readonly from?: readonly Person[];
  readonly to?: readonly Person[];
  readonly cc?: readonly Person[];
  readonly date?: string;
  readonly subject?: string;
  readonly html?: string;
  readonly text?: string;
  readonly attachments?: readonly { readonly name: string; readonly size: number; readonly type: string; readonly ownerOnly?: boolean; readonly stored?: boolean }[];
}

interface OwnMail {
  readonly state: 'own';
  readonly account: string;
  readonly email: Email;
  readonly inTrash: boolean;
}

interface SharedMail {
  readonly state: 'shared';
  readonly shareId: string;
  readonly snapshot: MailSnapshot;
  /** End to end: the share as it came (its files are ciphertext, opened here on download). */
  readonly sealed?: SharedCopy;
}

type Detail = { readonly state: 'loading' } | { readonly state: 'gone' } | { readonly state: 'failed' } | OwnMail | SharedMail;

/** Your own mail as it is now: gone when it was deleted for good. */
export async function ownDetail(item: Pick<ResolvedRef, 'entity'>): Promise<Detail> {
  const where = await whereIs(item);
  if (!where) return { state: 'gone' };
  const [got, trash] = await getEngine().jmap([
    ['Email/get', { accountId: where.account, ids: [where.id], properties: PEEK_PROPS }],
    ['Mailbox/query', { accountId: where.account, filter: { role: 'trash' } }],
  ]);
  const email = ((got?.list as readonly Email[] | undefined) ?? [])[0];
  if (!email) return { state: 'gone' };
  const trashIds = new Set((trash?.ids as readonly string[] | undefined) ?? []);
  const boxes = Object.keys(email.mailboxIds ?? {});
  return { state: 'own', account: where.account, email, inTrash: boxes.length > 0 && boxes.every((id) => trashIds.has(id)) };
}

export async function sharedDetail(shareId: string, signal: AbortSignal): Promise<Detail> {
  const share = await fetchShare<RefShare | null>(shareId, signal);
  const raw = share?.snapshot;
  if (!share || !raw || typeof raw !== 'object') return { state: 'gone' };
  if (!('e2e' in raw)) return { state: 'shared', shareId, snapshot: raw };
  // End to end: the copy opens on this device (kit/ref); one it can't open shows as not loaded.
  const copy: SharedCopy = { ...share, id: share.id || shareId };
  let opened: SharedCopy;
  try {
    opened = await openSharedCopy(copy);
  } catch {
    return { state: 'failed' };
  }
  return { state: 'shared', shareId, snapshot: opened.snapshot, sealed: copy };
}

/** A copied attachment of an end-to-end share: fetched, opened here, then saved. */
async function saveSealedFile(share: SharedCopy, url: string, name: string, type: string): Promise<void> {
  const cipher = await getEngine().http.get<Blob>(url, { expect: 'blob', timeoutMs: 0 });
  const plain = await openSharedFile(share, cipher, type);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(plain);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}

/** The mail behind a reference, read again when the reference's answer changes. */
function useDetail(item: ResolvedRef): Detail {
  const [detail, setDetail] = useState<Detail>({ state: 'loading' });
  const key = `${item.name}:${item.shareId ?? ''}:${item.entity?.accountId ?? ''}:${item.entity?.id ?? ''}`;
  useEffect(() => {
    const abort = new AbortController();
    setDetail({ state: 'loading' });
    const load = item.shareId ? sharedDetail(item.shareId, abort.signal) : ownDetail(item);
    load.then(
      (found) => !abort.signal.aborted && setDetail(found),
      () => !abort.signal.aborted && setDetail({ state: 'failed' }),
    );
    return () => abort.abort();
  }, [key]);
  return detail;
}

const whenOf = (value: string | null | undefined): string => {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? formatInstant(at, { dateStyle: 'medium', timeStyle: 'short' }) : '';
};

const nameOf = (person: Person | EmailAddress | undefined): string => person?.name?.trim() || person?.email || '';

/** The first lines: the preview the server gives, else the text, cut at a word. */
export function firstLines(text: string, limit: number = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) return flat;
  const cut = flat.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function Notice({ icon, text }: Readonly<{ icon: string; text: string }>) {
  return (
    <div class="kit-ref-notice">
      <Icon name={icon} size={20} class="kit-ref-notice-icon" />
      <p>{text}</p>
    </div>
  );
}

function Head({ from, date, subject }: Readonly<{ from: Person | undefined; date: string; subject: string }>) {
  return (
    <div class="mail-ref-head">
      {from ? <Avatar person={{ ...(from.name ? { name: from.name } : {}), email: from.email }} size={32} label="" /> : null}
      <div class="mail-ref-who">
        <p class="mail-ref-from" title={from?.email}>
          {nameOf(from) || t('mail.ref.noSender')}
        </p>
        {date ? <p class="mail-ref-date">{date}</p> : null}
      </div>
      <p class="mail-ref-subject">{subject || t('mail.list.noSubject')}</p>
    </div>
  );
}

function reply(account: string, emailId: string): void {
  closePeek();
  closeRefViewer();
  openComposer(composeValue({ mode: 'reply', account, emailId }), mailView.peek()?.route ?? null);
}

function OwnPeek({ detail, compact }: Readonly<{ detail: OwnMail; compact: boolean }>) {
  const { email, account } = detail;
  return (
    <>
      <Head from={email.from?.[0]} date={whenOf(email.receivedAt ?? email.sentAt)} subject={email.subject ?? ''} />
      {detail.inTrash ? (
        <p class="mail-ref-trash" role="note">
          <Icon name="trash-2" size={14} /> {t('mail.ref.inTrash')}
        </p>
      ) : null}
      {email.preview ? <p class="mail-ref-preview">{compact ? firstLines(email.preview) : email.preview}</p> : null}
      {email.hasAttachment ? (
        <p class="mail-ref-files">
          <Icon name="paperclip" size={14} /> {t('mail.ref.hasFiles')}
        </p>
      ) : null}
      <div class="mail-ref-actions">
        <Button size="sm" icon="reply" onClick={() => reply(account, email.id)}>
          {t('mail.ref.reply')}
        </Button>
      </div>
    </>
  );
}

/** A shared copy's attachments: the copied ones download, bigger ones only their owner has. */
function SharedFiles({ shareId, files, sealed }: Readonly<{ shareId: string; files: NonNullable<MailSnapshot['attachments']>; sealed: SharedCopy | undefined }>) {
  if (!files.length) return null;
  return (
    <ul class="mail-ref-attachments" aria-label={t('mail.ref.attachments')}>
      {files.map((file, index) => {
        const label = `${file.name} · ${formatSize(file.size)}`;
        if (file.ownerOnly || file.stored === false) {
          return (
            <li key={`${index}:${file.name}`} class="mail-ref-attachment mail-ref-attachment-off" title={t('mail.ref.ownerOnly')}>
              <Icon name="lock" size={14} />
              <span>{label}</span>
            </li>
          );
        }
        return (
          <li key={`${index}:${file.name}`}>
            <a
              class="mail-ref-attachment"
              href={shareFileUrl(shareId, index)}
              download={file.name}
              onClick={
                sealed
                  ? (event) => {
                      event.preventDefault();
                      saveSealedFile(sealed, shareFileUrl(shareId, index), file.name, file.type).catch(() => toast({ message: t('mail.ref.fileFailed'), tone: 'error' }));
                    }
                  : undefined
              }
            >
              <Icon name="paperclip" size={14} />
              <span>{label}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/** The shared body, cleaned again the way received mail is (no remote pictures). */
function SharedBody({ snapshot }: Readonly<{ snapshot: MailSnapshot }>) {
  const cleaned = useMemo(() => {
    const html = snapshot.html?.trim() ? snapshot.html : `<div class="aird-plain">${escapeText(snapshot.text ?? '')}</div>`;
    return cleanHtml(html, { images: { kind: 'block' }, inline: () => null });
  }, [snapshot.html, snapshot.text]);
  return (
    <div class="mail-ref-body">
      <MessageFrame html={cleaned.html} css={cleaned.css} title={snapshot.subject || t('mail.list.noSubject')} look={frameLook()} quoteLabel={t('mail.reader.showQuoted')} />
    </div>
  );
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
}

function SharedPeek({ item, detail, compact }: Readonly<{ item: ResolvedRef; detail: SharedMail; compact: boolean }>) {
  const { snapshot } = detail;
  const to = [...(snapshot.to ?? []), ...(snapshot.cc ?? [])].map(nameOf).filter(Boolean);
  return (
    <>
      <Head from={snapshot.from?.[0]} date={whenOf(snapshot.date)} subject={snapshot.subject ?? ''} />
      {to.length ? <p class="mail-ref-to">{t('mail.ref.to', { names: to.join(', ') })}</p> : null}
      {compact ? <p class="mail-ref-preview">{firstLines(snapshot.text ?? '')}</p> : <SharedBody snapshot={snapshot} />}
      <SharedFiles shareId={detail.shareId} files={snapshot.attachments ?? []} sealed={detail.sealed} />
      <p class="mail-ref-copy">
        <Icon name="eye" size={14} /> {item.owner ? t('mail.ref.copyFrom', { name: item.owner }) : t('mail.ref.copy')}
      </p>
    </>
  );
}

function MailDetail({ item, compact }: Readonly<{ item: ResolvedRef; compact: boolean }>) {
  const detail = useDetail(item);
  let body;
  if (detail.state === 'loading') body = <Skeleton lines={3} />;
  else if (detail.state === 'gone') body = <Notice icon="trash" text={goneText('mail', item.title)} />;
  else if (detail.state === 'failed') body = <ErrorState title={t('mail.ref.failed')} />;
  else if (detail.state === 'own') body = <OwnPeek detail={detail} compact={compact} />;
  else body = <SharedPeek item={item} detail={detail} compact={compact} />;
  return (
    <div class="mail-ref" data-state={detail.state} aria-busy={detail.state === 'loading'}>
      {body}
    </div>
  );
}

export function MailPeek({ item, compact = true }: RefPeekProps) {
  return <MailDetail item={item} compact={compact} />;
}

/** Your own mail in Mail's reader (the mailboxes and identities loaded as Mail would). */
function OwnView({ item, onClose }: Readonly<{ item: ResolvedRef; onClose: () => void }>) {
  const [where, setWhere] = useState<{ account: string; id: string } | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const { accounts } = useMailAccounts();
  const me = useMe();
  const sets = mailboxSets.value;
  useEffect(() => {
    let live = true;
    loadSession()
      .then(() => whereIs(item))
      .then(
        (found) => live && setWhere(found),
        () => live && setFailed(true),
      );
    return () => {
      live = false;
    };
  }, [item.entity?.id, item.entity?.accountId]);
  const addresses = myAddresses();
  const meSet = useMemo(() => {
    const out = new Set(addresses);
    if (me?.mail.primary) out.add(me.mail.primary.toLowerCase());
    for (const shared of me?.mail.shared ?? []) out.add(shared.address.toLowerCase());
    return out;
  }, [addresses.size, me?.mail.primary]);
  if (failed) return <ErrorState title={t('mail.ref.failed')} />;
  if (where === undefined) return <Skeleton lines={6} />;
  if (where === null) return <Notice icon="trash" text={goneText('mail', item.title)} />;
  const route = readRoute({ account: where.account, emailAccount: where.account, email: where.id });
  return (
    <div class="mail-ref-view">
      <MailLoaders accounts={accounts} />
      <Reader route={route} account={where.account} emailId={where.id} sets={sets} me={meSet} onClose={onClose} />
    </div>
  );
}

export function MailView({ item, onClose }: RefViewProps) {
  if (item.shareId) {
    return (
      <div class="mail-ref-view">
        <MailDetail item={item} compact={false} />
      </div>
    );
  }
  return <OwnView item={item} onClose={onClose} />;
}
