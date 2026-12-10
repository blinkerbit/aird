// Blocked and safe senders (Stalwart's x:BlockedSender and x:SafeSender:
// addresses or @domains), and masked addresses (x:MaskedEmail: random
// addresses that forward here, each one switched off on its own).
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, promptDialog } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import type { MessageKey } from '@contracts/ui';
import { t } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { addSenders, createMasked, destroyMasked, readMasked, readSenders, removeSenders, senderLists, updateMasked, type MaskedEmail, type SenderList } from '../../data/senders';
import { plural } from '../../i18n';
import { SettingsGroup } from '../rows';

const BAD_CHAR = /[\s@<>(),;:"]/;
const cleanPart = (part: string) => part.length > 0 && !BAD_CHAR.test(part);

/** An address ("ana@example.com") or a domain ("example.com"); the domain needs a dot inside it. */
function isEntry(entry: string): boolean {
  const parts = entry.split('@');
  if (parts.length > 2) return false;
  if (parts.length === 2 && !cleanPart(parts[0] ?? '')) return false;
  const domain = parts[parts.length - 1] ?? '';
  return cleanPart(domain) && domain.slice(1, -1).includes('.');
}

/** "ana@example.com, @spam.test" → clean entries; returns the bad ones too. */
export function parseEntries(text: string): { good: string[]; bad: string[] } {
  const good: string[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const entry = raw.trim().toLowerCase().replace(/^@/, '');
    if (!entry) continue;
    if (isEntry(entry)) good.push(raw.trim().startsWith('@') || !entry.includes('@') ? `@${entry}` : entry);
    else bad.push(raw.trim());
  }
  return { good: [...new Set(good)], bad };
}

function entriesProblem(value: string): string | null {
  const { good, bad } = parseEntries(value);
  if (bad.length) return t('mail.senders.badEntries', { list: bad.join(', ') });
  return good.length ? null : t('mail.senders.nothing');
}

/** Each list's wording. */
const LIST_TEXT = {
  'x:BlockedSender': {
    title: 'mail.senders.blockedTitle',
    hint: 'mail.senders.blockedHint',
    add: 'mail.senders.addBlocked',
    ask: 'mail.senders.blockTitle',
    confirm: 'mail.senders.block',
    added: 'mail.senders.blocked',
    none: 'mail.senders.noBlocked',
    remove: 'mail.senders.unblock',
    removed: 'mail.senders.unblocked',
  },
  'x:SafeSender': {
    title: 'mail.senders.safeTitle',
    hint: 'mail.senders.safeHint',
    add: 'mail.senders.addSafe',
    ask: 'mail.senders.safeTitle',
    confirm: 'mail.senders.trust',
    added: 'mail.senders.trusted',
    none: 'mail.senders.noSafe',
    remove: 'mail.senders.remove',
    removed: 'mail.senders.untrusted',
  },
} as const satisfies Record<SenderList, Record<string, MessageKey>>;

/** Ask for addresses or domains to add to a list; null when cancelled. */
async function askEntries(list: SenderList): Promise<string[] | null> {
  const text = await promptDialog({
    title: t(LIST_TEXT[list].ask),
    label: t('mail.senders.entries'),
    body: t('mail.senders.entriesHint'),
    placeholder: 'name@example.com, @example.org',
    confirmLabel: t(LIST_TEXT[list].confirm),
    validate: entriesProblem,
  });
  return text ? parseEntries(text).good : null;
}

function SenderListGroup({ account, list }: Readonly<{ account: string; list: SenderList }>) {
  const key = `${list}\n${account}`;
  const entries = senderLists.value.get(key);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(entries ? 'ready' : 'loading');
  const [filter, setFilter] = useState('');
  const words = LIST_TEXT[list];
  const load = () => {
    setStatus('loading');
    readSenders(list, account)
      .then(() => setStatus('ready'))
      .catch(() => setStatus('error'));
  };
  useEffect(load, [account, list]);
  const shown = (entries ?? []).filter((entry) => !filter.trim() || entry.address.includes(filter.trim().toLowerCase()));

  const add = async () => {
    const good = await askEntries(list);
    if (!good) return;
    try {
      await addSenders(list, account, good);
      toast({ message: plural(words.added, good.length), tone: 'success' });
    } catch {
      toast({ message: t('mail.senders.saveFailed'), tone: 'error' });
    }
  };

  const remove = async (id: string, address: string) => {
    try {
      await removeSenders(list, account, [id]);
      toast({ message: t(words.removed, { address }), tone: 'success', undo: () => void addSenders(list, account, [address]) });
    } catch {
      toast({ message: t('mail.senders.saveFailed'), tone: 'error' });
    }
  };

  return (
    <SettingsGroup
      title={t(words.title)}
      hint={t(words.hint)}
      actions={
        <Button size="sm" variant="secondary" icon="plus" disabled={status !== 'ready'} onClick={add}>
          {t(words.add)}
        </Button>
      }
    >
      {status === 'loading' && !entries ? <Skeleton lines={3} /> : null}
      {status === 'error' ? <ErrorState title={t('mail.senders.loadFailed')} onRetry={load} /> : null}
      {entries && entries.length > 8 ? <SearchField label={t('mail.senders.search')} value={filter} onValue={setFilter} size="sm" /> : null}
      {entries?.length === 0 ? <p class="mail-settings-hint">{t(words.none)}</p> : null}
      {shown.length ? (
        <ul class="mail-settings-list" aria-label={t(words.title)}>
          {shown.map((entry) => (
            <li key={entry.id} class="mail-settings-item">
              <span class="mail-settings-item-main">{entry.address}</span>
              <Button size="xs" variant="ghost" icon="x" onClick={() => remove(entry.id, entry.address)}>
                {t(words.remove)}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
  );
}

export function SendersPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const account = accounts.find((item) => item.isPrimary) ?? accounts[0];
  if (!account) return null;
  return (
    <>
      <SenderListGroup account={account.id} list="x:BlockedSender" />
      <SenderListGroup account={account.id} list="x:SafeSender" />
    </>
  );
}

function MaskedRow({ account, item, onChanged }: Readonly<{ account: string; item: MaskedEmail; onChanged: () => void }>) {
  const enabled = item.state !== 'disabled';
  const copy = async () => {
    await navigator.clipboard.writeText(item.email);
    toast({ message: t('mail.masked.copied', { address: item.email }), tone: 'success', timeoutMs: 2500 });
  };
  const toggle = async () => {
    try {
      await updateMasked(account, item.id, { state: enabled ? 'disabled' : 'enabled' });
      toast({ message: t(enabled ? 'mail.masked.paused' : 'mail.masked.resumed', { address: item.email }), tone: 'success' });
      onChanged();
    } catch {
      toast({ message: t('mail.masked.saveFailed'), tone: 'error' });
    }
  };
  const describe = async () => {
    const text = await promptDialog({ title: t('mail.masked.describeTitle'), label: t('mail.masked.description'), value: item.description ?? '', confirmLabel: t('mail.settings.save') });
    if (text === null) return;
    try {
      await updateMasked(account, item.id, { description: text.trim() });
      onChanged();
    } catch {
      toast({ message: t('mail.masked.saveFailed'), tone: 'error' });
    }
  };
  const remove = async () => {
    const ok = await confirmDialog({ title: t('mail.masked.deleteTitle', { address: item.email }), body: t('mail.masked.deleteBody'), confirmLabel: t('mail.masked.delete'), danger: true });
    if (!ok) return;
    try {
      await destroyMasked(account, item.id);
      toast({ message: t('mail.masked.deleted', { address: item.email }), tone: 'success' });
      onChanged();
    } catch {
      toast({ message: t('mail.masked.saveFailed'), tone: 'error' });
    }
  };
  const last = item.lastMessageAt ? Date.parse(item.lastMessageAt) : Number.NaN;
  return (
    <li class={`mail-settings-item mail-masked-item${enabled ? '' : ' is-off'}`}>
      <span class="mail-settings-item-main">
        <span class="mail-masked-address">{item.email}</span>
        <span class="mail-settings-item-sub">
          {[item.description || item.forDomain || t('mail.masked.noDescription'), enabled ? null : t('mail.masked.pausedLabel'), Number.isNaN(last) ? null : t('mail.masked.lastMail', { when: formatInstant(last, { dateStyle: 'medium' }) })].filter(Boolean).join(' · ')}
        </span>
      </span>
      <IconButton icon="copy" size="xs" variant="ghost" label={t('mail.masked.copy', { address: item.email })} onClick={copy} />
      <IconButton icon="pencil" size="xs" variant="ghost" label={t('mail.masked.describe', { address: item.email })} onClick={describe} />
      <Button size="xs" variant="ghost" onClick={toggle}>
        {t(enabled ? 'mail.masked.pause' : 'mail.masked.resume')}
      </Button>
      <IconButton icon="trash" size="xs" variant="ghost" label={t('mail.masked.deleteNamed', { address: item.email })} onClick={remove} />
    </li>
  );
}

export function MaskedPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const account = accounts.find((item) => item.isPrimary) ?? accounts[0];
  const [items, setItems] = useState<readonly MaskedEmail[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    if (!account) return;
    setFailed(false);
    readMasked(account.id)
      .then(setItems)
      .catch(() => setFailed(true));
  };
  useEffect(load, [account?.id]);
  if (!account) return null;

  const create = async () => {
    const description = await promptDialog({ title: t('mail.masked.newTitle'), label: t('mail.masked.description'), body: t('mail.masked.newBody'), placeholder: t('mail.masked.descriptionPlaceholder'), confirmLabel: t('mail.masked.create') });
    if (description === null) return;
    try {
      const made = await createMasked(account.id, description.trim() ? { description: description.trim() } : {});
      if (made) {
        await navigator.clipboard?.writeText(made.email).catch(() => undefined);
        toast({ message: t('mail.masked.created', { address: made.email }), tone: 'success' });
      }
      load();
    } catch {
      toast({ message: t('mail.masked.saveFailed'), tone: 'error' });
    }
  };

  return (
    <SettingsGroup
      title={t('mail.masked.title')}
      hint={t('mail.masked.hint')}
      actions={
        <Button size="sm" variant="primary" icon="plus" disabled={!items} onClick={create}>
          {t('mail.masked.new')}
        </Button>
      }
    >
      {failed ? <ErrorState title={t('mail.masked.loadFailed')} onRetry={load} /> : null}
      {!items && !failed ? <Skeleton lines={3} /> : null}
      {items && !items.length ? <EmptyState icon="shield" title={t('mail.masked.empty')} body={t('mail.masked.emptyHint')} /> : null}
      {items?.length ? (
        <ul class="mail-settings-list" aria-label={t('mail.masked.title')}>
          {items.map((item) => (
            <MaskedRow key={item.id} account={account.id} item={item} onChanged={load} />
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
  );
}
