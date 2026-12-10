// A message attached to a message (.eml, message/rfc822): shown like any
// message (parsed by the mail server, cleaned and framed by the reader), and
// imported into a folder on request. Loaded only when one is opened.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { assembleBody, primeBody } from '../data/bodies';
import { mailboxName } from '../data/mailboxes';
import { KEYWORD, type EmailAddress, type EmailBodyPart, type EmailBodyValue } from '../data/types';
import { mailboxSets } from '../state/context';
import { ask } from '../pickers/host';
import { FolderPicker } from '../pickers/FolderPicker';
import { addressLabel, fullTime } from '../list/MailRow';
import { MessageBody } from './MessageBody';

interface Parsed {
  readonly subject?: string | null;
  readonly from?: readonly EmailAddress[] | null;
  readonly to?: readonly EmailAddress[] | null;
  readonly sentAt?: string | null;
  readonly htmlBody?: readonly EmailBodyPart[];
  readonly textBody?: readonly EmailBodyPart[];
  readonly bodyValues?: Readonly<Record<string, EmailBodyValue>>;
}

/** Parse the attached message on the server and put its body where the reader looks for it. */
async function parseAttached(account: string, blobId: string): Promise<Parsed> {
  const [answer] = await getEngine().jmap([['Email/parse', { accountId: account, blobIds: [blobId], properties: ['subject', 'from', 'to', 'sentAt', 'htmlBody', 'textBody', 'bodyValues'], fetchAllBodyValues: true }]]);
  const parsed = (answer?.parsed as Readonly<Record<string, Parsed>> | undefined)?.[blobId];
  if (!parsed) throw new Error('unparsable');
  primeBody(account, `file:${blobId}`, assembleBody(parsed.htmlBody ?? [], parsed.textBody ?? [], parsed.bodyValues ?? {}));
  return parsed;
}

/**
 * Import the attached message into a folder the person picks. The gateway
 * imports only what this person uploaded, so it is downloaded and uploaded
 * again first.
 */
export async function importMessage(account: string, blobId: string, name: string): Promise<void> {
  const set = mailboxSets.value.get(account);
  if (!set) return;
  const title = t('mail.eml.importTitle', { name });
  const folder = await ask<string>((done) => <FolderPicker title={title} set={set} confirmLabel={t('mail.eml.importHere')} onDone={done} />);
  if (!folder) return;
  const engine = getEngine();
  const blob = await engine.download(account, blobId, name, 'message/rfc822');
  const uploaded = await engine.upload(account, new Blob([blob], { type: 'message/rfc822' }));
  const [answer] = await engine.jmap([['Email/import', { accountId: account, emails: { m: { blobId: uploaded.blobId, mailboxIds: { [folder]: true }, keywords: { [KEYWORD.seen]: true } } } }]]);
  const created = (answer?.created as Readonly<Record<string, { id?: string }>> | undefined)?.m?.id;
  const refused = (answer?.notCreated as Readonly<Record<string, { type?: string; description?: string }>> | undefined)?.m;
  if (!created && refused?.type !== 'alreadyExists') throw new Error(refused?.description || t('mail.eml.importFailed'));
  toast({
    message: t('mail.eml.imported', { folder: mailboxName(set.byId.get(folder)) }),
    tone: 'success',
    ...(created ? { undo: () => engine.jmap([['Email/set', { accountId: account, destroy: [created] }]]).then(() => undefined) } : {}),
  });
}

/** The preview of an attached message: its headers, its body, and Import. */
export function EmlPreview({ account, blobId, name }: Readonly<{ account: string; blobId: string; name: string }>) {
  const [parsed, setParsed] = useState<Parsed | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const [images, setImages] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    parseAttached(account, blobId).then(
      (found) => live && setParsed(found),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [account, blobId, tries]);
  if (failed) return <ErrorState title={t('mail.preview.failed')} body={t('mail.preview.failedHint')} onRetry={() => setTries(tries + 1)} />;
  if (!parsed) return <Spinner label={t('mail.preview.loading')} />;
  const from = parsed.from?.[0];
  const sent = parsed.sentAt ? Date.parse(parsed.sentAt) : null;
  return (
    <div class="mail-eml">
      <dl class="mail-details">
        <div class="mail-details-row">
          <dt>{t('mail.details.from')}</dt>
          <dd>{from ? `${addressLabel(from)} <${from.email}>` : ''}</dd>
        </div>
        {parsed.to?.length ? (
          <div class="mail-details-row">
            <dt>{t('mail.details.to')}</dt>
            <dd>{parsed.to.map((address) => addressLabel(address)).join(', ')}</dd>
          </div>
        ) : null}
        {sent ? (
          <div class="mail-details-row">
            <dt>{t('mail.details.sent')}</dt>
            <dd>{fullTime(sent)}</dd>
          </div>
        ) : null}
        <div class="mail-details-row">
          <dt>{t('mail.details.subject')}</dt>
          <dd>{parsed.subject ?? ''}</dd>
        </div>
      </dl>
      <MessageBody account={account} emailId={`file:${blobId}`} sender={from?.email} title={parsed.subject || name} junk={false} showImages={images} onShowImages={() => setImages(true)} plain={false} />
      <div class="mail-eml-actions">
        <Button size="sm" variant="soft" icon="mail-plus" onClick={() => importMessage(account, blobId, name)}>
          {t('mail.eml.import')}
        </Button>
      </div>
    </div>
  );
}
