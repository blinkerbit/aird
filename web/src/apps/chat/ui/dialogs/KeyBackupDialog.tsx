// The chat encryption key's backup, as on the old page: what the key is, when
// this browser last saved it, download the key file, and restore from a file
// (then the page reloads). The file holds the private key as it is (there is
// no passphrase), so it must be kept safe. Restoring from OneDrive works only
// where the OneDrive browser is loaded (see lib/legacy/chat/key-backup.ts).
import type { JSX } from 'preact';
import { useId, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { cx } from '@kit/cx';
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { downloadKeyBackup, e2eSupported, importKeyBackup, type KeyBackupBundle } from '@lib/legacy/chat/e2e';
import { oneDriveKeyRestore } from '@lib/legacy/chat/key-backup';
import { readRaw } from '@lib/storage';
import { fullTime } from '../time';
import type { DialogBaseProps } from './base';
import { reloadPage } from './page';
import { errorText, whoAmI } from './shared';

/** Set by the encryption engine when the key file was saved (an ISO time). */
const BACKUP_AT = 'aird.chat.e2e.backupAt';
const RELOAD_DELAY_MS = 1200;

interface Note {
  readonly tone: 'info' | 'success' | 'error';
  readonly text: string;
}

function lastBackupText(): string {
  const at = readRaw(BACKUP_AT, 'local');
  if (!at) return t('chat.dialog.keyNoBackup');
  const when = fullTime(at);
  return when ? t('chat.dialog.keyLastBackup', { when }) : t('chat.dialog.keyBackupRecorded');
}

function isBundle(value: unknown): value is KeyBackupBundle {
  if (typeof value !== 'object' || value === null) return false;
  const bundle = value as Partial<KeyBackupBundle>;
  return bundle.kind === 'aird-chat-e2e-identity' && bundle.v === 1 && typeof bundle.username === 'string';
}

/** The key file's contents, checked: the right kind, and this person's. */
export async function readKeyFile(file: File, user: string): Promise<KeyBackupBundle> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error(t('chat.dialog.keyNotAFile'));
  }
  if (!isBundle(parsed)) throw new Error(t('chat.dialog.keyNotAFile'));
  if (parsed.username !== user) throw new Error(t('chat.dialog.keyWrongPerson', { owner: parsed.username }));
  return parsed;
}

const NOTE_ICON = { info: 'info', success: 'circle-check', error: 'circle-alert' } as const;
const NOTE_CLASS = { info: 'text-fg-muted', success: 'text-fg-success', error: 'text-fg-error' } as const;

export default function KeyBackupDialog({ open, onDone, onClosed }: Readonly<DialogBaseProps<undefined>>): JSX.Element {
  const user = whoAmI();
  const supported = e2eSupported();
  const oneDrive = oneDriveKeyRestore();
  const [last, setLast] = useState(lastBackupText);
  const [note, setNote] = useState<Note | null>(null);
  const [restoring, setRestoring] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const backupId = useId();
  const restoreId = useId();
  const close = (): void => onDone(undefined);

  const download = async (): Promise<void> => {
    setNote(null);
    try {
      await downloadKeyBackup();
      setLast(lastBackupText());
      setNote({ tone: 'success', text: t('chat.dialog.keyDownloaded') });
    } catch (error) {
      setNote({ tone: 'error', text: errorText(error) });
      throw error;
    }
  };

  const restoreFile = (file: File | undefined): void => {
    if (!file) return;
    setRestoring(true);
    setNote({ tone: 'info', text: t('chat.dialog.keyReading') });
    readKeyFile(file, user)
      .then((bundle) => importKeyBackup(bundle, user))
      .then(
        () => {
          setNote({ tone: 'success', text: t('chat.dialog.keyRestored') });
          setTimeout(reloadPage, RELOAD_DELAY_MS);
        },
        (error: unknown) => {
          setRestoring(false);
          setNote({ tone: 'error', text: errorText(error) });
        },
      );
  };

  const restoreOneDrive = async (): Promise<void> => {
    if (!oneDrive) return;
    setNote({ tone: 'info', text: t('chat.dialog.keyOneDriveLooking', { path: oneDrive.path }) });
    try {
      await oneDrive.restore(user);
      setNote({ tone: 'info', text: t('chat.dialog.keyOneDriveDone') });
    } catch (error) {
      setNote({ tone: 'error', text: errorText(error) });
      throw error;
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={t('chat.dialog.keyTitle')}
      variant="sheet"
      dismissable={!restoring}
      footer={
        <Button variant="ghost" onClick={close} disabled={restoring}>
          {t('core.action.close')}
        </Button>
      }
    >
      <div class="chat-key">
        <p>{t('chat.dialog.keyIntro')}</p>
        <p class="chat-key-warning">
          <Icon name="warning" size={16} />
          <span>{t('chat.dialog.keyWarning')}</span>
        </p>
        {supported ? null : (
          <p class="chat-key-warning text-fg-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{t('chat.dialog.noCrypto')}</span>
          </p>
        )}
        <section class="chat-settings-section" aria-labelledby={backupId}>
          <h3 id={backupId} class="chat-settings-heading">
            {t('chat.dialog.keyBackupTitle')}
          </h3>
          <p class="text-sm text-fg-muted">{last}</p>
          <div class="chat-key-actions">
            <Button variant="primary" icon="download" disabled={!supported || restoring} onClick={download}>
              {t('chat.dialog.keyDownload')}
            </Button>
          </div>
        </section>
        <section class="chat-settings-section" aria-labelledby={restoreId}>
          <h3 id={restoreId} class="chat-settings-heading">
            {t('chat.dialog.keyRestoreTitle')}
          </h3>
          <p class="text-sm text-fg-muted">{t('chat.dialog.keyRestoreText')}</p>
          <div class="chat-key-actions">
            <Button variant="secondary" icon="upload" busy={restoring} disabled={!supported} onClick={() => fileInput.current?.click()}>
              {t('chat.dialog.keyRestoreFile')}
            </Button>
            {oneDrive ? (
              <Button variant="secondary" icon="folder-open" disabled={!supported || restoring} onClick={restoreOneDrive}>
                {t('chat.dialog.keyRestoreOneDrive', { path: oneDrive.path })}
              </Button>
            ) : null}
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="application/json,.json"
            hidden
            data-testid="key-file-input"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              restoreFile(file);
            }}
          />
          {oneDrive ? null : (
            <p class="text-sm text-fg-muted">
              {t('chat.dialog.keyOneDriveClassic')}{' '}
              {/* The router keeps /chat links in this app; this one must load the classic page from the server. */}
              <a class="link link-primary" href="/chat?ui=old" onClick={(event) => event.stopPropagation()}>
                {t('chat.dialog.keyOpenClassic')}
              </a>
            </p>
          )}
        </section>
        <p class={cx('chat-key-note', note && NOTE_CLASS[note.tone])} aria-live="polite">
          {note ? (
            <>
              <Icon name={NOTE_ICON[note.tone]} size={16} />
              <span>{note.text}</span>
            </>
          ) : null}
        </p>
      </div>
    </Dialog>
  );
}
