// Redirect: the message goes on unchanged, still from its sender, to new
// recipients. Only who it goes to (and which of your addresses passes it on)
// is asked; nothing is written and no draft is kept.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { cx } from '@kit/cx';
import { useBreakpoint } from '@kit/layout';
import { getSetting, t, useMe } from '@shell';
import type { MailAccount } from '../data/accounts';
import type { MailboxSet } from '../data/mailboxes';
import { myAddresses, useIdentities } from '../data/identities';
import type { Email } from '../data/types';
import { addressLabel } from '../list/MailRow';
import { deliveredTo } from '../reader/headers';
import type { ComposeTarget } from '../state/compose-route';
import type { MailRoute } from '../state/route';
import { soloOutcome } from '../state/windows';
import { cannotSend } from './checks';
import { chooseFrom, domainsOf, fromFor, markOriginals, rememberRecipients, replyOnlyIds } from './helpers';
import type { Recipient } from './model';
import { CcToggles, FromField } from './parts';
import { prepare } from './prepare';
import { Recipients, freshRecipients, type RecipientField } from './Recipients';
import { redirect } from './redirect-message';

export interface RedirectProps {
  readonly route: MailRoute;
  readonly accounts: readonly MailAccount[];
  readonly sets: ReadonlyMap<string, MailboxSet>;
  readonly target: ComposeTarget;
  readonly onClose: () => void;
}

function useOriginal(target: ComposeTarget, account: string): { original: Email | null; failed: boolean } {
  const [original, setOriginal] = useState<Email | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    prepare(target, account, myAddresses()).then(
      (ready) => {
        if (!live) return;
        setOriginal(ready.original);
        setFailed(!ready.original);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [target.emailId]);
  return { original, failed };
}

export function RedirectForm({ route, accounts, sets, target, onClose }: Readonly<RedirectProps>) {
  const phone = useBreakpoint() === 'phone';
  const me = useMe();
  const account = target.account ?? route.account ?? '';
  const accountInfo = accounts.find((item) => item.id === account);
  const identities = useIdentities(account);
  const { original, failed } = useOriginal(target, account);
  const [identityId, setIdentityId] = useState<string | null>(null);
  const [lists, setLists] = useState<Readonly<Record<RecipientField, readonly Recipient[]>>>({ to: [], cc: [], bcc: [] });
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [sending, setSending] = useState(false);
  const ownDomains = useMemo(() => domainsOf(identities), [identities]);
  const identity = identities.find((item) => item.id === identityId) ?? null;
  const drafts = sets.get(account)?.byRole.get('drafts')?.id ?? null;

  useEffect(() => {
    if (!original || !identities.length || identities.some((item) => item.id === identityId)) return;
    setIdentityId(chooseFrom(identities, { fromEmail: null, original, mode: 'forward', replyOnly: replyOnlyIds(account), deliveredTo: deliveredTo(original) }).identity?.id ?? null);
  }, [identities, original]);

  const setField = (field: RecipientField) => (value: readonly Recipient[]) => setLists((old) => ({ ...old, [field]: value }));
  const move = (recipient: Recipient, from: RecipientField, into: RecipientField) => {
    const key = recipient.email.toLowerCase();
    setLists((old) => ({ ...old, [from]: old[from].filter((item) => item.email.toLowerCase() !== key), [into]: freshRecipients([...old[into], recipient], []) }));
    if (into === 'cc') setShowCc(true);
    if (into === 'bcc') setShowBcc(true);
  };

  const send = async (): Promise<void> => {
    const recipients = [...lists.to, ...lists.cc, ...lists.bcc];
    const blocked = cannotSend(accountInfo, identity) ?? (recipients.length ? null : 'mail.compose.noRecipients');
    if (blocked || !identity || !accountInfo) {
      toast({ message: t(blocked ?? 'mail.compose.noIdentity'), tone: 'error' });
      return;
    }
    if (!original?.blobId || !drafts) {
      toast({ message: t('mail.error.foldersLoading'), tone: 'warning' });
      return;
    }
    setSending(true);
    const label = t('mail.compose.redirectLabel', { subject: original.subject || t('mail.list.noSubject') });
    const undoSeconds = Math.max(0, Number(getSetting<number>('mail.undo_send') ?? 10) || 0);
    try {
      const sent = await redirect({ account, identityId: identity.id, blobId: original.blobId, from: fromFor(identity, me, null), to: lists.to, cc: lists.cc, bcc: lists.bcc, drafts, undoSeconds, serverHold: accountInfo.maxDelayedSend, label });
      const marked = markOriginals(account, sets.get(account), 'redirect', [original], label, null);
      rememberRecipients(recipients);
      let undone = false;
      sent.done.catch((error: unknown) => {
        if (!undone) toast({ message: t('mail.compose.redirectFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
      });
      toast({
        message: t('mail.compose.redirected'),
        tone: 'success',
        timeoutMs: Math.max(5000, undoSeconds * 1000),
        ...(undoSeconds > 0
          ? {
              undo: async () => {
                undone = true;
                await sent.undo();
                await marked?.undo();
                toast({ message: t('mail.compose.unredirected'), tone: 'info' });
              },
            }
          : {}),
      });
      if (route.solo && !route.email) soloOutcome.value = 'sent';
      onClose();
    } catch (error) {
      toast({ message: t('mail.compose.redirectFailed', { reason: error instanceof Error ? error.message : '' }), tone: 'error' });
    } finally {
      setSending(false);
    }
  };

  const title = t('mail.compose.redirectTitle');
  const sender = original?.from?.[0];
  return (
    <section class={cx('mail-composer', phone && 'mail-composer-phone')} aria-label={title}>
      <header class="mail-composer-head">
        <h2 class="mail-composer-title">{title}</h2>
        <IconButton icon="x" label={t('mail.compose.close')} onClick={onClose} />
      </header>
      {failed ? <p class="p-4">{t('mail.compose.loadFailed')}</p> : null}
      {!failed && !original ? (
        <div class="p-6">
          <Spinner label={t('mail.compose.loading')} />
        </div>
      ) : null}
      {original ? (
        <div class="mail-composer-body">
          <div class="mail-banner" role="note">
            <Icon name="corner-up-right" size={16} />
            <span class="mail-banner-text">{t('mail.compose.redirectNote', { sender: sender ? addressLabel(sender) : '' })}</span>
          </div>
          <FromField account={account} identityId={identityId} tag={null} accounts={accounts.filter((item) => item.id === account)} identities={identities} tags={[]} onPick={(_account, id) => setIdentityId(id)} onTag={null} />
          <Recipients label={t('mail.compose.to')} field="to" value={lists.to} onChange={setField('to')} onMove={move} ownDomains={ownDomains} autoFocus trailing={<CcToggles showCc={showCc} showBcc={showBcc} onCc={() => setShowCc(true)} onBcc={() => setShowBcc(true)} />} />
          {showCc ? <Recipients label={t('mail.compose.cc')} field="cc" value={lists.cc} onChange={setField('cc')} onMove={move} ownDomains={ownDomains} /> : null}
          {showBcc ? <Recipients label={t('mail.compose.bcc')} field="bcc" value={lists.bcc} onChange={setField('bcc')} onMove={move} ownDomains={ownDomains} /> : null}
          <div class="mail-redirect-summary">
            <span class="mail-redirect-subject">{original.subject || t('mail.list.noSubject')}</span>
            <span class="text-fg-muted text-sm">{original.preview ?? ''}</span>
          </div>
        </div>
      ) : null}
      <footer class="mail-composer-foot">
        <Button variant="primary" icon="corner-up-right" busy={sending} disabled={!original} onClick={send}>
          {t('mail.compose.redirectSend')}
        </Button>
        <span class="flex-1" />
        <Button variant="ghost" onClick={onClose}>
          {t('mail.compose.cancel')}
        </Button>
      </footer>
    </section>
  );
}
