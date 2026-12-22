// The chat encryption key's backup, as on the old page: what the key is, when
// this browser last saved it, download the key file, and restore from a file
// (then the page reloads). The file holds the private key as it is (there is
// no passphrase), so it must be kept safe. People with the OneDrive browser
// can also back up to and restore from their saved OneDrive folder (see
// lib/legacy/chat/key-backup.ts). OneDrive's own sign-in can't show over this
// dialog, so Sign in answers 'onedrive-sign-in' and the host signs in, then
// opens the dialog again.
import type { JSX } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { cx } from '@kit/cx';
import { Dialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { downloadKeyBackup, e2eSupported, importKeyBackup, type KeyBackupBundle } from '@lib/legacy/chat/e2e';
import { loadOneDriveKeyBackup, type OneDriveKeyBackup } from '@lib/legacy/chat/key-backup';
import { readRaw } from '@lib/storage';
import { useMe } from '@shell';
import { fullTime } from '../time';
import { e2eeFlag, keysState } from '../../e2ee/state';
import type { DialogBaseProps, KeyBackupNext } from './base';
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

/** OneDrive for the key, for people the OneDrive browser plugin is on for. */
interface OneDriveView {
  readonly allowed: boolean;
  /** Null while it loads; false when it could not load. */
  readonly drive: OneDriveKeyBackup | null | false;
  /** Null until known. */
  readonly signedIn: boolean | null;
  /** The backup module found OneDrive signed out after all. */
  readonly signedOut: () => void;
}

function useOneDrive(): OneDriveView {
  const allowed = useMe()?.plugins['onedrive_browser'] === true;
  const [drive, setDrive] = useState<OneDriveKeyBackup | null | false>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!allowed) return undefined;
    let live = true;
    const find = async (): Promise<void> => {
      const found = await loadOneDriveKeyBackup();
      if (!live) return;
      setDrive(found ?? false);
      if (!found) return;
      const yes = await found.signedIn().catch(() => false);
      if (live) setSignedIn(yes);
    };
    void find();
    return () => {
      live = false;
    };
  }, [allowed]);
  return { allowed, drive, signedIn, signedOut: () => setSignedIn(false) };
}

/** While OneDrive loads, when it is signed out (with Sign in), or when it could not load. */
function OneDriveStatus({ view, onSignIn }: Readonly<{ view: OneDriveView; onSignIn: () => void }>): JSX.Element | null {
  if (!view.allowed) return null;
  if (view.drive === null) {
    return (
      <p class="chat-key-onedrive text-sm text-fg-muted" role="status">
        {t('chat.dialog.keyOneDriveLoading')}
      </p>
    );
  }
  if (view.drive === false) {
    return (
      <p class="chat-key-onedrive text-sm text-fg-muted">{t('chat.dialog.keyOneDriveFailed')}</p>
    );
  }
  if (view.signedIn !== false) return null;
  return (
    <div class="chat-key-onedrive">
      <p class="text-sm text-fg-muted">{t('chat.dialog.keyOneDriveSignedOut')}</p>
      <Button variant="secondary" size="sm" onClick={onSignIn}>
        {t('chat.dialog.keyOneDriveSignIn')}
      </Button>
    </div>
  );
}

export default function KeyBackupDialog({ open, onDone, onClosed }: Readonly<DialogBaseProps<KeyBackupNext>>): JSX.Element {
  const user = whoAmI();
  const supported = e2eSupported();
  const oneDrive = useOneDrive();
  const drive = oneDrive.drive || null;
  const [last, setLast] = useState(lastBackupText);
  const [note, setNote] = useState<Note | null>(null);
  // Which restore is under way: nothing else may start, and the dialog stays open.
  const [restoring, setRestoring] = useState<'file' | 'onedrive' | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const backupId = useId();
  const restoreId = useId();
  // Escape and the corner button close too; not in the middle of a restore.
  const close = (): void => {
    if (restoring === null) onDone(undefined);
  };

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
    setRestoring('file');
    setNote({ tone: 'info', text: t('chat.dialog.keyReading') });
    readKeyFile(file, user)
      .then((bundle) => importKeyBackup(bundle, user))
      .then(
        () => {
          setNote({ tone: 'success', text: t('chat.dialog.keyRestored') });
          setTimeout(reloadPage, RELOAD_DELAY_MS);
        },
        (error: unknown) => {
          setRestoring(null);
          setNote({ tone: 'error', text: errorText(error) });
        },
      );
  };

  const backupOneDrive = async (): Promise<void> => {
    if (!drive) return;
    setNote({ tone: 'info', text: t('chat.dialog.keyOneDriveSaving', { path: drive.path }) });
    let saved: boolean;
    try {
      saved = await drive.backup();
    } catch (error) {
      setNote({ tone: 'error', text: errorText(error) });
      throw error;
    }
    if (!saved) {
      oneDrive.signedOut();
      setNote(null);
      return;
    }
    setLast(lastBackupText());
    setNote({ tone: 'success', text: t('chat.dialog.keyOneDriveSaved', { path: drive.path }) });
  };

  const restoreOneDrive = async (): Promise<void> => {
    if (!drive) return;
    setRestoring('onedrive');
    setNote({ tone: 'info', text: t('chat.dialog.keyOneDriveLooking', { path: drive.path }) });
    let restored: boolean;
    try {
      restored = await drive.restore(user);
    } catch (error) {
      setRestoring(null);
      setNote({ tone: 'error', text: errorText(error) });
      throw error;
    }
    if (restored) {
      // The backup module reloads the page itself.
      setNote({ tone: 'success', text: t('chat.dialog.keyRestored') });
      return;
    }
    setRestoring(null);
    oneDrive.signedOut();
    setNote(null);
  };

  const busy = restoring !== null;
  const driveReady = supported && !busy && oneDrive.signedIn === true;
  // End-to-end encryption on: the recovery kit replaces the key file (no export without a passphrase).
  const replaced = e2eeFlag() && keysState.value !== 'disabled' && keysState.value !== 'off';

  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={t('chat.dialog.keyTitle')}
      variant="sheet"
      dismissable={!busy}
      footer={
        <Button variant="ghost" onClick={close} disabled={busy}>
          {t('core.action.close')}
        </Button>
      }
    >
      <div class="chat-key">
        <p>{t('chat.dialog.keyIntro')}</p>
        {replaced ? (
          <p class="chat-key-warning" role="note">
            <Icon name="lock" size={16} />
            <span>{t('chat.e2ee.kitReplaces')}</span>
          </p>
        ) : (
          <p class="chat-key-warning">
            <Icon name="warning" size={16} />
            <span>{t('chat.dialog.keyWarning')}</span>
          </p>
        )}
        {supported ? null : (
          <p class="chat-key-warning text-fg-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{t('chat.dialog.noCrypto')}</span>
          </p>
        )}
        <section class="chat-settings-section" aria-labelledby={backupId} hidden={replaced}>
          <h3 id={backupId} class="chat-settings-heading">
            {t('chat.dialog.keyBackupTitle')}
          </h3>
          <p class="text-sm text-fg-muted">{last}</p>
          <div class="chat-key-actions">
            <Button variant="primary" icon="download" disabled={!supported || busy || replaced} onClick={download}>
              {t('chat.dialog.keyDownload')}
            </Button>
            {drive ? (
              <Button variant="secondary" icon="upload" disabled={!driveReady || replaced} onClick={backupOneDrive}>
                {t('chat.dialog.keyBackupOneDrive', { path: drive.path })}
              </Button>
            ) : null}
          </div>
        </section>
        <section class="chat-settings-section" aria-labelledby={restoreId}>
          <h3 id={restoreId} class="chat-settings-heading">
            {t('chat.dialog.keyRestoreTitle')}
          </h3>
          <p class="text-sm text-fg-muted">{t('chat.dialog.keyRestoreText')}</p>
          <div class="chat-key-actions">
            <Button
              variant="secondary"
              icon="upload"
              busy={restoring === 'file'}
              disabled={!supported || restoring === 'onedrive'}
              onClick={() => fileInput.current?.click()}
            >
              {t('chat.dialog.keyRestoreFile')}
            </Button>
            {drive ? (
              <Button variant="secondary" icon="folder-open" disabled={!driveReady} onClick={restoreOneDrive}>
                {t('chat.dialog.keyRestoreOneDrive', { path: drive.path })}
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
        </section>
        <OneDriveStatus view={oneDrive} onSignIn={() => onDone('onedrive-sign-in')} />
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
