// Under an encrypted message in the reader: that it is encrypted, the files
// that were inside it (decrypted on this device, downloaded from memory), and
// what to do when this device can't open it. The reader loads this file only
// for PGP/MIME mail with the e2ee flag on.
import { useEffect } from 'preact/hooks';
import { Button } from '@kit/button';
import { LockedNotice } from '@kit/e2ee';
import { Icon } from '@kit/icons';
import { fileIcon, formatSize } from '@lib/files';
import { loadStrings } from '@lib/i18n';
import { t } from '@shell';
import type { Email } from '../data/types';
import { Attachments } from '../reader/Attachments';
import { startDownload } from '../reader/attachments-data';
import { pgpPayload } from './chips';
import type { OpenedFile } from './mime';
import { openState } from './open';

/** Object URLs live this long after a download starts. */
const URL_LIFE_MS = 60_000;

function download(file: OpenedFile): void {
  const url = URL.createObjectURL(new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.type }));
  startDownload(url, file.name || t('mail.e2ee.unnamed'));
  setTimeout(() => URL.revokeObjectURL(url), URL_LIFE_MS);
}

function Files({ files }: Readonly<{ files: readonly OpenedFile[] }>) {
  if (!files.length) return null;
  return (
    <ul class="mail-e2ee-files" aria-label={t('mail.e2ee.files')}>
      {files.map((file, index) => {
        const name = file.name || t('mail.e2ee.unnamed');
        return (
          <li key={`${index}:${name}`} class="mail-e2ee-file">
            <Icon name={fileIcon(file.type, name)} size={18} />
            <span class="mail-e2ee-file-name">{name}</span>
            <span class="mail-e2ee-file-size">{formatSize(file.size)}</span>
            <Button size="sm" variant="ghost" icon="download" aria-label={t('mail.e2ee.download', { name })} onClick={() => download(file)}>
              {t('mail.e2ee.downloadShort')}
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export function EncryptedExtras({ account, email }: Readonly<{ account: string; email: Email }>) {
  useEffect(() => {
    // LockedNotice's words are in the keys section's lazy catalog.
    void loadStrings('keys').catch(() => undefined);
  }, []);
  const state = openState(account, email.id);
  return (
    <section class="mail-e2ee-extras" aria-label={t('mail.e2ee.label')}>
      <p class="mail-e2ee-badge">
        <Icon name="lock" size={14} />
        <span>{state?.kind === 'open' ? t('mail.e2ee.openedHere') : t('mail.e2ee.label')}</span>
      </p>
      {state?.kind === 'open' ? <Files files={state.files} /> : null}
      {state?.kind === 'locked' ? <LockedNotice reason="locked" /> : null}
      {state?.kind === 'nokey' || state?.kind === 'failed' ? (
        <>
          <p class="mail-e2ee-note">{t(state.kind === 'nokey' ? 'mail.e2ee.noKeyNote' : 'mail.e2ee.failedNote')}</p>
          <Attachments account={account} parts={pgpPayload(email.attachments)} subject={email.subject ?? ''} emailId={email.id} />
        </>
      ) : null}
    </section>
  );
}
