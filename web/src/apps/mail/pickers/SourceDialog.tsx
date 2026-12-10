// Show original: the message exactly as it arrived (headers and source), to
// read, copy or save as .eml.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Dialog } from '@kit/dialog';
import { Button } from '@kit/button';
import { Spinner, ErrorState } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { downloadUrl, startDownload } from '../reader/attachments-data';

const MAX_SHOWN = 2_000_000;

export function SourceDialog({ account, blobId, name, onDone }: Readonly<{ account: string; blobId: string; name: string; onDone: (value: null) => void }>) {
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    getEngine()
      .download(account, blobId, name, 'message/rfc822', { signal: controller.signal })
      .then(async (blob) => {
        setCut(blob.size > MAX_SHOWN);
        setText(await blob.slice(0, MAX_SHOWN).text());
      })
      .catch(() => !controller.signal.aborted && setFailed(true));
    return () => controller.abort();
  }, [account, blobId]);

  const split = text === null ? -1 : text.search(/\r?\n\r?\n/);
  const headers = text !== null && split > 0 ? text.slice(0, split) : (text ?? '');
  const body = text !== null && split > 0 ? text.slice(split).replace(/^\s+/, '') : '';

  return (
    <Dialog
      open
      onClose={() => onDone(null)}
      title={t('mail.source.title')}
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            icon="copy"
            disabled={text === null}
            onClick={async () => {
              await navigator.clipboard.writeText(text ?? '');
              toast({ message: t('mail.source.copied'), tone: 'success' });
            }}
          >
            {t('mail.source.copy')}
          </Button>
          <Button variant="secondary" icon="download" onClick={() => startDownload(downloadUrl(account, blobId, name), name)}>
            {t('mail.source.download')}
          </Button>
          <Button variant="primary" onClick={() => onDone(null)}>
            {t('mail.source.close')}
          </Button>
        </>
      }
    >
      {failed ? <ErrorState title={t('mail.source.failed')} /> : null}
      {text === null && !failed ? <Spinner label={t('mail.source.loading')} /> : null}
      {text !== null ? (
        <div class="mail-source">
          <h3 class="mail-source-head">{t('mail.source.headers')}</h3>
          <pre class="mail-source-text" tabIndex={0}>
            {headers}
          </pre>
          {body ? (
            <>
              <h3 class="mail-source-head">{t('mail.source.body')}</h3>
              <pre class="mail-source-text" tabIndex={0}>
                {body}
              </pre>
            </>
          ) : null}
          {cut ? <p class="text-sm text-fg-muted">{t('mail.source.cut')}</p> : null}
        </div>
      ) : null}
    </Dialog>
  );
}
