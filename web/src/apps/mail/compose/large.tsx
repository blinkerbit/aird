// Large files go as Aird share links instead of attachments: a file from the
// device is put in Files first (through the mail server, as an upload), a
// file from Files is shared where it is. Each link can expire and can need an
// access code, which the sender passes on separately. Files has no download
// limit for shares, so none is offered.
import { useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { formatInstant } from '@lib/time';
import { getSetting, t } from '@shell';
import type { MailFileSaved } from '@contracts/wire.generated';
import { escapeHtml } from '../data/bodies';
import { fileIcon, formatSize } from '../reader/attachments-data';

export interface ShareOptions {
  /** Days the link works; null: until it's taken down in Files. */
  readonly days: number | null;
  /** Ask for an access code before the download. */
  readonly code: boolean;
}

export interface ShareLink {
  readonly url: string;
  readonly name: string;
  readonly size: number;
  readonly expires: number | null;
  readonly code: string | null;
}

export interface BigFile {
  readonly name: string;
  readonly size: number;
}

const MB = 1024 * 1024;

/** Files over this go better as links (the mail.large_file_limit setting, in MB). */
export function largeLimit(): number {
  const mb = getSetting<number>('mail.large_file_limit');
  return (typeof mb === 'number' && mb > 0 ? mb : 20) * MB;
}

/** Put an uploaded mail blob into Files; its path there. */
export async function saveToFiles(account: string, blobId: string, name: string, type: string): Promise<string> {
  const saved = await getEngine().http.post<MailFileSaved>('/api/mail/files/save', { accountId: account, blobId, name, type, folder: t('mail.large.folder') });
  return saved.path;
}

/** Share a file that's in Files as a link. */
export async function shareFile(path: string, file: BigFile, options: ShareOptions): Promise<ShareLink> {
  const expires = options.days ? Date.now() + options.days * 86_400_000 : null;
  const answer = await getEngine().http.post<{ readonly url?: string; readonly secret_token?: string }>('/share/create', {
    paths: [path],
    share_type: 'static',
    disable_token: !options.code,
    ...(expires ? { expiry_date: new Date(expires).toISOString() } : {}),
  });
  if (!answer.url) throw new Error('share');
  return { url: new URL(answer.url, globalThis.location.origin).href, name: file.name, size: file.size, expires, code: answer.secret_token ?? null };
}

/** What a link says about itself: size, and when it stops working. */
function linkNote(link: ShareLink): string {
  const size = formatSize(link.size);
  return link.expires ? t('mail.large.noteExpires', { size, when: formatInstant(link.expires, { dateStyle: 'medium' }) }) : t('mail.large.note', { size });
}

/** The link as it goes into a formatted message. */
export function linkHtml(link: ShareLink): string {
  return `<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.name)}</a> (${escapeHtml(linkNote(link))})</p>`;
}

/** The link as it goes into a plain-text message. */
export function linkText(link: ShareLink): string {
  return `${link.name} (${linkNote(link)}): ${link.url}`;
}

const EXPIRY = ['1', '7', '30', 'never'] as const;
type Expiry = (typeof EXPIRY)[number];

export type LargeChoice = { readonly kind: 'link'; readonly options: ShareOptions } | { readonly kind: 'attach' };

/** Ask how big files go: as links (with an expiry and maybe a code), or attached anyway when they fit. */
export function LargeDialog({ files, canAttach, onDone }: Readonly<{ files: readonly BigFile[]; canAttach: boolean; onDone: (choice: LargeChoice | null) => void }>) {
  const [expiry, setExpiry] = useState<Expiry>('7');
  const [code, setCode] = useState(false);
  const labels: Record<Expiry, string> = { '1': t('mail.large.day'), '7': t('mail.large.week'), '30': t('mail.large.month'), never: t('mail.large.never') };
  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.large.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.large.cancel')}
          </Button>
          {canAttach ? (
            <Button variant="secondary" onClick={() => onDone({ kind: 'attach' })}>
              {t('mail.large.attach')}
            </Button>
          ) : null}
          <Button variant="primary" icon="link" onClick={() => onDone({ kind: 'link', options: { days: expiry === 'never' ? null : Number(expiry), code } })}>
            {t('mail.large.share')}
          </Button>
        </>
      }
    >
      <div class="grid gap-3">
        <p>{canAttach ? t('mail.large.body') : t('mail.large.tooBig')}</p>
        <ul class="mail-large-files" aria-label={t('mail.large.files')}>
          {files.map((file) => (
            <li key={file.name} class="mail-large-file">
              <Icon name={fileIcon('', file.name)} size={16} />
              <span class="truncate">{file.name}</span>
              <span class="text-fg-muted text-sm">{formatSize(file.size)}</span>
            </li>
          ))}
        </ul>
        <Select label={t('mail.large.expires')} options={EXPIRY.map((value) => ({ value, label: labels[value] }))} value={expiry} onChange={setExpiry} />
        <Check label={t('mail.large.code')} description={t('mail.large.codeHint')} checked={code} onChange={setCode} />
      </div>
    </Dialog>
  );
}

/** The access codes to pass on, separately from the message. */
export function CodesDialog({ links, onDone }: Readonly<{ links: readonly ShareLink[]; onDone: () => void }>) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(code);
    } catch {
      setCopied(null);
    }
  };
  return (
    <Dialog
      open
      onClose={onDone}
      title={t('mail.large.codesTitle')}
      size="sm"
      footer={
        <Button variant="primary" onClick={onDone}>
          {t('mail.large.done')}
        </Button>
      }
    >
      <p class="mb-3">{t('mail.large.codesBody')}</p>
      <ul class="mail-large-files">
        {links.map((link) =>
          link.code ? (
            <li key={link.url} class="mail-large-code">
              <span class="truncate font-medium">{link.name}</span>
              <code class="mail-large-code-text">{link.code}</code>
              <Button size="xs" variant="ghost" icon={copied === link.code ? 'check' : 'copy'} onClick={() => void copy(link.code ?? '')}>
                {copied === link.code ? t('mail.large.copied') : t('mail.large.copy')}
              </Button>
            </li>
          ) : null,
        )}
      </ul>
    </Dialog>
  );
}
