// Attach files from Aird's Files: browse folders, tick files, attach. The
// server copies each file into the mail account as a blob. Files too big to
// attach (or over the large-file size) go back to the composer to be sent as
// share links instead; a file that fails to attach says so and the rest go on.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Spinner, ErrorState, EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import type { MailFileAttached } from '@contracts/wire.generated';
import { t } from '@shell';
import { formatSize, fileIcon } from '../reader/attachments-data';

interface Entry {
  readonly name: string;
  readonly is_dir: boolean;
  readonly size_bytes?: number;
}

/** A file picked in Files. */
export interface PickedFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
}

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

export interface FilesPickerProps {
  readonly open: boolean;
  readonly account: string;
  /** Bytes the message can still take as attachments. */
  readonly room: number;
  /** Files at least this big go as links (the large-file setting). */
  readonly linkFrom: number;
  readonly onClose: () => void;
  readonly onAttached: (parts: readonly MailFileAttached[]) => void;
  /** Files to send as links: too big to attach, or over the large-file size. */
  readonly onLinks: (files: readonly PickedFile[]) => void;
}

/** Which picked files are attached and which go as links, keeping the attachments within the room left. */
export function splitPicked(files: readonly PickedFile[], room: number, linkFrom: number): { attach: PickedFile[]; link: PickedFile[] } {
  const attach: PickedFile[] = [];
  const link: PickedFile[] = [];
  let left = room;
  for (const file of files) {
    if (file.size >= linkFrom || file.size > left) link.push(file);
    else {
      attach.push(file);
      left -= file.size;
    }
  }
  return { attach, link };
}

/** Copy files from Files into the mail account; a file that fails is named in a toast and the rest go on. */
export async function attachFromFiles(account: string, files: readonly PickedFile[]): Promise<MailFileAttached[]> {
  const parts: MailFileAttached[] = [];
  const failures: string[] = [];
  for (const file of files) {
    try {
      parts.push(await getEngine().http.post<MailFileAttached>('/api/mail/files/attach', { accountId: account, path: file.path }));
    } catch {
      failures.push(file.name);
    }
  }
  if (failures.length) toast({ message: t('mail.files.attachFailed', { list: failures.join(', ') }), tone: 'error' });
  return parts;
}

export function FilesPicker({ open, account, room, linkFrom, onClose, onAttached, onLinks }: Readonly<FilesPickerProps>) {
  const [folder, setFolder] = useState('');
  const [entries, setEntries] = useState<readonly Entry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlyMap<string, PickedFile>>(new Map());
  const [busy, setBusy] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    setEntries(null);
    setFailed(false);
    getEngine()
      .http.get<{ files?: readonly Entry[] }>(`/api/files/${folder.split('/').map(encodeURIComponent).join('/')}`)
      .then(
        (answer) => live && setEntries([...(answer.files ?? [])].sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name))),
        () => live && setFailed(true),
      );
    return () => {
      live = false;
    };
  }, [open, folder, tries]);

  const crumbs = folder ? folder.split('/') : [];
  const attach = async () => {
    setBusy(true);
    const { attach: small, link } = splitPicked([...picked.values()], room, linkFrom);
    let parts: MailFileAttached[] = [];
    try {
      parts = await attachFromFiles(account, small);
    } finally {
      setBusy(false);
    }
    if (parts.length) onAttached(parts);
    if (link.length) onLinks(link);
    setPicked(new Map());
    onClose();
  };

  const toggle = (path: string, entry: Entry) => {
    const next = new Map(picked);
    if (next.has(path)) next.delete(path);
    else next.set(path, { path, name: entry.name, size: entry.size_bytes ?? 0 });
    setPicked(next);
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('mail.files.title')}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('mail.files.cancel')}
          </Button>
          <Button variant="primary" disabled={!picked.size} busy={busy} onClick={attach}>
            {t('mail.files.attach', { count: picked.size })}
          </Button>
        </>
      }
    >
      <nav class="mail-files-crumbs" aria-label={t('mail.files.where')}>
        <button type="button" class="link" onClick={() => setFolder('')}>
          {t('mail.files.home')}
        </button>
        {crumbs.map((name, index) => (
          <span key={`${index}-${name}`}>
            {' / '}
            <button type="button" class="link" onClick={() => setFolder(crumbs.slice(0, index + 1).join('/'))}>
              {name}
            </button>
          </span>
        ))}
      </nav>
      {failed ? <ErrorState title={t('mail.files.failed')} onRetry={() => setTries(tries + 1)} /> : null}
      {!entries && !failed ? <Spinner label={t('mail.files.loading')} /> : null}
      {entries && !entries.length ? <EmptyState icon="folder-open" title={t('mail.files.empty')} /> : null}
      {entries?.length ? (
        <ul class="mail-files-list">
          {entries.map((entry) => {
            const path = join(folder, entry.name);
            const on = picked.has(path);
            const big = (entry.size_bytes ?? 0) >= linkFrom;
            return (
              <li key={entry.name}>
                {entry.is_dir ? (
                  <button type="button" class="mail-files-row" onClick={() => setFolder(path)}>
                    <Icon name="folder" size={18} />
                    <span class="truncate">{entry.name}</span>
                    <Icon name="chevron-right" size={16} />
                  </button>
                ) : (
                  <button type="button" class={cx('mail-files-row', on && 'mail-files-picked')} aria-pressed={on} onClick={() => toggle(path, entry)}>
                    <Icon name={on ? 'square-check' : fileIcon('', entry.name)} size={18} />
                    <span class="truncate">{entry.name}</span>
                    {big ? <span class="mail-files-link-note">{t('mail.files.asLink')}</span> : null}
                    <span class="mail-files-size">{formatSize(entry.size_bytes ?? 0)}</span>
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </Dialog>
  );
}
