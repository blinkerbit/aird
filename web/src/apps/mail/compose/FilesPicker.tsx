// Attach files from Aird's Files: browse folders, tick files, attach. The
// server copies each file into the mail account as a blob.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Spinner, ErrorState, EmptyState } from '@kit/states';
import { cx } from '@kit/cx';
import type { MailFileAttached } from '@contracts/wire.generated';
import { t } from '@shell';
import { formatSize, fileIcon } from '../reader/attachments-data';

interface Entry {
  readonly name: string;
  readonly is_dir: boolean;
  readonly size_bytes?: number;
}

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

export function FilesPicker({ open, account, onClose, onAttached }: Readonly<{ open: boolean; account: string; onClose: () => void; onAttached: (parts: readonly MailFileAttached[]) => void }>) {
  const [folder, setFolder] = useState('');
  const [entries, setEntries] = useState<readonly Entry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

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
  }, [open, folder]);

  const crumbs = folder ? folder.split('/') : [];
  const attach = async () => {
    setBusy(true);
    try {
      const parts: MailFileAttached[] = [];
      for (const path of picked) parts.push(await getEngine().http.post<MailFileAttached>('/api/mail/files/attach', { accountId: account, path }));
      onAttached(parts);
      setPicked(new Set());
      onClose();
    } finally {
      setBusy(false);
    }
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
      {failed ? <ErrorState title={t('mail.files.failed')} onRetry={() => setFolder(folder)} /> : null}
      {!entries && !failed ? <Spinner label={t('mail.files.loading')} /> : null}
      {entries && !entries.length ? <EmptyState icon="folder-open" title={t('mail.files.empty')} /> : null}
      {entries?.length ? (
        <ul class="mail-files-list">
          {entries.map((entry) => {
            const path = join(folder, entry.name);
            const on = picked.has(path);
            return (
              <li key={entry.name}>
                {entry.is_dir ? (
                  <button type="button" class="mail-files-row" onClick={() => setFolder(path)}>
                    <Icon name="folder" size={18} />
                    <span class="truncate">{entry.name}</span>
                    <Icon name="chevron-right" size={16} />
                  </button>
                ) : (
                  <button
                    type="button"
                    class={cx('mail-files-row', on && 'mail-files-picked')}
                    aria-pressed={on}
                    onClick={() => {
                      const next = new Set(picked);
                      if (on) next.delete(path);
                      else next.add(path);
                      setPicked(next);
                    }}
                  >
                    <Icon name={on ? 'square-check' : fileIcon('', entry.name)} size={18} />
                    <span class="truncate">{entry.name}</span>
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
