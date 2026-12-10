// "Save to a folder…": pick a folder in Aird's Files for an attachment.
// Browse with the breadcrumbs, open folders, then Save here.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { ask } from '../pickers/host';

interface Entry {
  readonly name: string;
  readonly is_dir: boolean;
}

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

function FolderDialog({ name, onDone }: Readonly<{ name: string; onDone: (folder: string | null) => void }>) {
  const [folder, setFolder] = useState('');
  const [folders, setFolders] = useState<readonly string[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    setFolders(null);
    setFailed(false);
    getEngine()
      .http.get<{ files?: readonly Entry[] }>(`/api/files/${folder.split('/').map(encodeURIComponent).join('/')}`)
      .then(
        (answer) => live && setFolders((answer.files ?? []).filter((entry) => entry.is_dir).map((entry) => entry.name).sort((a, b) => a.localeCompare(b))),
        () => live && setFailed(true),
      );
    return () => {
      live = false;
    };
  }, [folder, tries]);

  const crumbs = folder ? folder.split('/') : [];
  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.attachment.saveToFolderTitle', { name })}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={() => onDone(null)}>
            {t('mail.files.cancel')}
          </Button>
          <Button variant="primary" icon="folder-down" onClick={() => onDone(folder)}>
            {t('mail.attachment.saveHere')}
          </Button>
        </>
      }
    >
      <nav class="mail-files-crumbs" aria-label={t('mail.files.where')}>
        <button type="button" class="link" onClick={() => setFolder('')}>
          {t('mail.files.home')}
        </button>
        {crumbs.map((part, index) => (
          <span key={`${index}-${part}`}>
            {' / '}
            <button type="button" class="link" onClick={() => setFolder(crumbs.slice(0, index + 1).join('/'))}>
              {part}
            </button>
          </span>
        ))}
      </nav>
      {failed ? <ErrorState title={t('mail.files.failed')} onRetry={() => setTries(tries + 1)} /> : null}
      {!folders && !failed ? <Spinner label={t('mail.files.loading')} /> : null}
      {folders && !folders.length ? <EmptyState icon="folder-open" title={t('mail.attachment.noFolders')} /> : null}
      {folders?.length ? (
        <ul class="mail-files-list">
          {folders.map((entry) => (
            <li key={entry}>
              <button type="button" class="mail-files-row" onClick={() => setFolder(join(folder, entry))}>
                <Icon name="folder" size={18} />
                <span class="truncate">{entry}</span>
                <Icon name="chevron-right" size={16} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </Dialog>
  );
}

/** Ask for a folder in Files ('' is the top); null when cancelled. */
export function pickFilesFolder(name: string): Promise<string | null> {
  return ask<string>((done) => <FolderDialog name={name} onDone={done} />);
}
