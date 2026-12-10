// Addresses you send from: name, Reply-To, automatic Bcc and a signature per
// address (JMAP Identity), how signatures are added, and for shared mailboxes
// whether mail goes out as the mailbox or on your behalf.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { EmptyState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useMe, useSetting } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { useIdentities } from '../../data/identities';
import type { EmailAddress, Identity } from '../../data/types';
import { whereOf } from '../../data/types';
import { formatRecipient, isAddress, parseRecipients } from '../../compose/model';
import { ChoiceSetting, saveSetting, SettingsGroup, SwitchSetting } from '../rows';
import { RichField } from '../RichField';

/** Addresses a person may have (the server holds the same line). */
export const MAX_IDENTITIES = 20;

const listText = (list: readonly EmailAddress[] | null | undefined) => (list ?? []).map((item) => formatRecipient({ ...(item.name ? { name: item.name } : {}), email: item.email })).join(', ');

const toAddresses = (text: string): EmailAddress[] => parseRecipients(text).map((item) => ({ name: item.name ?? null, email: item.email }));

function badAddresses(text: string): string | null {
  const wrong = parseRecipients(text).filter((item) => !isAddress(item.email));
  return wrong.length ? t('mail.settings.badAddresses', { list: wrong.map((item) => item.email).join(', ') }) : null;
}

interface IdentityDraft {
  name: string;
  replyTo: string;
  bcc: string;
  html: string;
  text: string;
}

const draftOf = (identity: Identity): IdentityDraft => ({
  name: identity.name ?? '',
  replyTo: listText(identity.replyTo),
  bcc: listText(identity.bcc),
  html: identity.htmlSignature ?? '',
  text: identity.textSignature ?? '',
});

/** Kept for replies only: not offered in From for new messages (the reply to mail sent to it still uses it). */
function ReplyOnly({ account, identity }: Readonly<{ account: string; identity: Identity }>) {
  const [all] = useSetting<Readonly<Record<string, readonly string[]>>>('mail.reply_only');
  const list = (all ?? {})[account] ?? [];
  const on = list.includes(identity.id);
  const change = (next: boolean) => void saveSetting('mail.reply_only', { ...(all ?? {}), [account]: next ? [...list, identity.id] : list.filter((id) => id !== identity.id) });
  return <Check variant="switch" label={t('mail.settings.identityReplyOnly')} description={t('mail.settings.identityReplyOnlyHint')} checked={on} onChange={change} />;
}

function IdentityCard({ account, identity }: Readonly<{ account: string; identity: Identity }>) {
  const [draft, setDraft] = useState<IdentityDraft>(() => draftOf(identity));
  const [saving, setSaving] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const saved = draftOf(identity);
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const replyError = badAddresses(draft.replyTo);
  const bccError = badAddresses(draft.bcc);
  // Changed elsewhere while untouched here: show the new values.
  useEffect(() => {
    if (!dirty) setDraft(draftOf(identity));
  }, [JSON.stringify(saved)]);

  const save = async () => {
    setSaving(true);
    try {
      const change = getEngine().change({
        ...whereOf(account, 'Identity'),
        update: { [identity.id]: { name: draft.name.trim(), replyTo: draft.replyTo.trim() ? toAddresses(draft.replyTo) : null, bcc: draft.bcc.trim() ? toAddresses(draft.bcc) : null, htmlSignature: draft.html, textSignature: draft.text } },
        label: t('mail.settings.identitySaving', { email: identity.email ?? '' }),
      });
      await change.done;
      toast({ message: t('mail.settings.identitySaved', { email: identity.email ?? '' }), tone: 'success' });
    } catch (error) {
      toast({ message: t('mail.settings.identityFailed'), tone: 'error' });
      throw error;
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({ title: t('mail.settings.identityDeleteTitle'), body: t('mail.settings.identityDeleteBody', { email: identity.email ?? '' }), confirmLabel: t('mail.settings.delete'), danger: true });
    if (!ok) return;
    try {
      await getEngine().change({ ...whereOf(account, 'Identity'), destroy: [identity.id], label: t('mail.settings.identityDeleting') }).done;
      toast({ message: t('mail.settings.identityDeleted', { email: identity.email ?? '' }), tone: 'success' });
    } catch {
      toast({ message: t('mail.settings.identityFailed'), tone: 'error' });
    }
  };

  return (
    <article class="mail-settings-card" aria-label={identity.email}>
      <header class="mail-settings-card-head">
        <strong class="mail-settings-card-title">{identity.email}</strong>
        {identity.mayDelete ? (
          <Button size="xs" variant="ghost" icon="trash" onClick={() => void remove()}>
            {t('mail.settings.delete')}
          </Button>
        ) : null}
      </header>
      <div class="mail-settings-card-body">
        <TextField label={t('mail.settings.identityName')} value={draft.name} onValue={(name) => setDraft({ ...draft, name })} />
        <TextField label={t('mail.settings.identityReplyTo')} hint={t('mail.settings.identityReplyToHint')} value={draft.replyTo} error={replyError} onValue={(replyTo) => setDraft({ ...draft, replyTo })} />
        <TextField label={t('mail.settings.identityBcc')} hint={t('mail.settings.identityBccHint')} value={draft.bcc} error={bccError} onValue={(bcc) => setDraft({ ...draft, bcc })} />
        <ReplyOnly account={account} identity={identity} />
        <RichField key={editorKey} label={t('mail.settings.signature')} html={draft.html || (draft.text ? `<p>${draft.text.replaceAll('<', '&lt;').replaceAll('\n', '<br>')}</p>` : '')} placeholder={t('mail.settings.signaturePlaceholder')} onChange={(html, text) => setDraft((now) => ({ ...now, html: text.trim() ? html : '', text: text.trim() }))} />
      </div>
      <footer class="mail-settings-card-foot">
        <Button
          size="sm"
          variant="ghost"
          disabled={!dirty || saving}
          onClick={() => {
            setDraft(saved);
            setEditorKey((key) => key + 1);
          }}
        >
          {t('mail.settings.revert')}
        </Button>
        <Button size="sm" variant="primary" busy={saving} disabled={!dirty || !!replyError || !!bccError} onClick={save}>
          {t('mail.settings.save')}
        </Button>
      </footer>
    </article>
  );
}

/** The domains an address of mine can be on: those of my addresses so far, and of my main address. */
function ownDomains(identities: readonly Identity[], primary: string | null | undefined): Set<string> {
  const domains = [...identities.map((identity) => identity.email ?? ''), primary ?? ''].map((email) => email.split('@')[1]?.toLowerCase() ?? '');
  return new Set(domains.filter(Boolean));
}

/** What's wrong with an address to add: not an address, not on my domains (the server refuses others), or there already. */
export function newIdentityProblem(text: string, identities: readonly Identity[], primary: string | null | undefined): string | null {
  const email = text.trim().toLowerCase();
  if (!isAddress(email)) return t('mail.settings.badAddress');
  const domains = ownDomains(identities, primary);
  if (domains.size && !domains.has(email.split('@')[1] ?? '')) return t('mail.settings.identityNotYours', { domains: [...domains].join(', ') });
  if (identities.some((identity) => identity.email?.toLowerCase() === email)) return t('mail.settings.identityExists');
  return null;
}

function AccountIdentities({ account }: Readonly<{ account: MailAccount }>) {
  const me = useMe();
  const identities = useIdentities(account.id);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setLoading(false), 4000);
    if (identities.length) setLoading(false);
    return () => clearTimeout(timer);
  }, [identities.length]);

  const add = async () => {
    const validate = (text: string): string | null => newIdentityProblem(text, identities, me?.mail.primary);
    const email = await promptDialog({
      title: t('mail.settings.identityAddTitle'),
      label: t('mail.settings.identityAddress'),
      body: t('mail.settings.identityAddBody'),
      placeholder: 'name@example.com',
      confirmLabel: t('mail.settings.identityAdd'),
      validate,
    });
    if (!email) return;
    try {
      const outcome = await getEngine().change({ ...whereOf(account.id, 'Identity'), create: { identity: { email: email.trim(), name: '' } }, label: t('mail.settings.identityAdding') }).done;
      if (!outcome.created?.identity) throw new Error('refused');
      toast({ message: t('mail.settings.identityAdded', { email: email.trim() }), tone: 'success' });
    } catch {
      toast({ message: t('mail.settings.identityAddFailed', { email: email.trim() }), tone: 'error' });
    }
  };

  if (!identities.length && loading) return <Skeleton lines={4} />;
  return (
    <SettingsGroup
      title={account.isPersonal ? t('mail.settings.yourAddresses') : account.name}
      hint={account.isPersonal ? t('mail.settings.yourAddressesHint') : t('mail.settings.sharedAddressesHint')}
      actions={
        account.isPersonal ? (
          <Button size="sm" variant="secondary" icon="plus" disabled={identities.length >= MAX_IDENTITIES} title={identities.length >= MAX_IDENTITIES ? t('mail.settings.identityMax', { count: MAX_IDENTITIES }) : undefined} onClick={() => void add()}>
            {t('mail.settings.identityAdd')}
          </Button>
        ) : null
      }
    >
      {identities.length ? identities.map((identity) => <IdentityCard key={identity.id} account={account.id} identity={identity} />) : <EmptyState icon="at-sign" title={t('mail.settings.noIdentities')} />}
    </SettingsGroup>
  );
}

function SharedSending({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const me = useMe();
  const [modes] = useSetting<Readonly<Record<string, 'as' | 'behalf'>>>('mail.send_mode');
  const shared = accounts.filter((account) => !account.isPersonal && account.canSubmit);
  if (!shared.length) return null;
  return (
    <SettingsGroup title={t('mail.settings.group.sharedSending')} hint={t('mail.settings.sharedSendingHint', { me: me?.mail.primary ?? '' })}>
      {shared.map((account) => (
        <div key={account.id} class="mail-settings-row">
          <Select
            label={account.name}
            options={[
              { value: 'as', label: t('mail.settings.sendAs'), description: t('mail.settings.sendAsHint') },
              { value: 'behalf', label: t('mail.settings.sendBehalf'), description: t('mail.settings.sendBehalfHint') },
            ]}
            value={(modes ?? {})[account.id] ?? 'as'}
            onChange={(mode) => void saveSetting('mail.send_mode', { ...(modes ?? {}), [account.id]: mode })}
          />
        </div>
      ))}
    </SettingsGroup>
  );
}

/** The footer added under every message; locked, it can't be left out of one. */
interface FooterValue {
  readonly html: string;
  readonly text: string;
  readonly locked?: boolean;
}

const NO_FOOTER: FooterValue = { html: '', text: '' };

function CompanyFooter() {
  const [footer] = useSetting<FooterValue | null>('mail.company_signature');
  const [draft, setDraft] = useState<FooterValue | null>(null);
  const value = draft ?? footer ?? NO_FOOTER;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(footer ?? NO_FOOTER);
  return (
    <div class="mail-settings-row">
      <RichField label={t('mail.settings.footer')} hint={t('mail.settings.footerHint')} html={value.html} onChange={(html, text) => setDraft({ ...value, html: text.trim() ? html : '', text: text.trim() })} />
      <Check variant="switch" label={t('mail.settings.footerLocked')} description={t('mail.settings.footerLockedHint')} checked={!!value.locked} disabled={!value.text} onChange={(locked) => setDraft({ ...value, locked })} />
      <div class="mail-settings-row-actions">
        <Button
          size="sm"
          variant="primary"
          disabled={!dirty}
          onClick={() => {
            void saveSetting('mail.company_signature', draft?.text ? draft : null);
            setDraft(null);
          }}
        >
          {t('mail.settings.save')}
        </Button>
      </div>
    </div>
  );
}

export function IdentitiesPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const sendable = accounts.filter((account) => account.canSubmit);
  return (
    <>
      {sendable.map((account) => (
        <AccountIdentities key={account.id} account={account} />
      ))}
      <SettingsGroup title={t('mail.settings.group.signatures')}>
        <SwitchSetting setting="mail.signature_auto" label={t('mail.settings.signatureAuto')} />
        <SwitchSetting setting="mail.signature_delimiter" label={t('mail.settings.signatureDelimiter')} hint={t('mail.settings.signatureDelimiterHint')} />
        <ChoiceSetting setting="mail.signature_placement" label={t('mail.settings.signaturePlacement')} options={[{ value: 'below', label: t('mail.settings.signatureBelow') }, { value: 'bottom', label: t('mail.settings.signatureBottom') }]} />
        <CompanyFooter />
      </SettingsGroup>
      <SharedSending accounts={accounts} />
    </>
  );
}
