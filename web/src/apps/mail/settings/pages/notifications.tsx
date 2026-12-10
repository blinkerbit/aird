// Mail notices: on or off, pushed or only in open tabs, which mailboxes and
// folders may notify. Stored as one setting (mail.notifications) that the
// server reads too. Quiet hours are shared by every section, in Profile.
import { Check } from '@kit/field';
import { t, useSetting } from '@shell';
import type { MailNotifySettings } from '@contracts/wire.generated';
import type { MailAccount } from '../../data/accounts';
import { mailboxName } from '../../data/mailboxes';
import { mailboxSets } from '../../state/context';
import { saveSetting, SettingsGroup, toggleIn } from '../rows';

const QUIET_ROLES = new Set(['junk', 'trash', 'sent', 'drafts', 'archive']);

export function NotificationsPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const [raw] = useSetting<MailNotifySettings>('mail.notifications');
  const value: Required<MailNotifySettings> = {
    enabled: raw?.enabled ?? true,
    push: raw?.push ?? true,
    inboxOnly: raw?.inboxOnly ?? false,
    mutedAccounts: raw?.mutedAccounts ?? [],
    mutedMailboxes: raw?.mutedMailboxes ?? [],
    calendarAlerts: raw?.calendarAlerts ?? true,
  };
  const save = (patch: Partial<MailNotifySettings>) => void saveSetting('mail.notifications', { ...value, ...patch });
  const off = !value.enabled;
  const sets = mailboxSets.value;
  return (
    <>
      <SettingsGroup title={t('mail.settings.group.notices')} hint={t('mail.settings.noticesHint')}>
        <div class="mail-settings-row">
          <Check variant="switch" label={t('mail.settings.noticesOn')} checked={value.enabled} onChange={(on) => save({ enabled: on })} />
        </div>
        <div class="mail-settings-row">
          <Check variant="switch" label={t('mail.settings.noticesPush')} description={t('mail.settings.noticesPushHint')} checked={value.push} disabled={off} onChange={(on) => save({ push: on })} />
        </div>
        <div class="mail-settings-row">
          <Check variant="switch" label={t('mail.settings.noticesInboxOnly')} description={t('mail.settings.noticesInboxOnlyHint')} checked={value.inboxOnly} disabled={off} onChange={(on) => save({ inboxOnly: on })} />
        </div>
        <div class="mail-settings-row">
          <Check variant="switch" label={t('mail.settings.calendarAlerts')} checked={value.calendarAlerts} onChange={(on) => save({ calendarAlerts: on })} />
        </div>
      </SettingsGroup>
      {accounts.length > 1 ? (
        <SettingsGroup title={t('mail.settings.group.noticeAccounts')}>
          <fieldset class="mail-settings-row mail-settings-checks" disabled={off}>
            <legend class="mail-settings-label">{t('mail.settings.noticeAccountsLabel')}</legend>
            {accounts.map((account) => (
              <Check
                key={account.id}
                label={account.name}
                checked={!value.mutedAccounts.includes(account.id)}
                disabled={off}
                onChange={(on) => save({ mutedAccounts: toggleIn(value.mutedAccounts, account.id, !on) })}
              />
            ))}
          </fieldset>
        </SettingsGroup>
      ) : null}
      {value.inboxOnly ? null : (
        <SettingsGroup title={t('mail.settings.group.noticeFolders')} hint={t('mail.settings.noticeFoldersHint')}>
          {accounts.map((account) => {
            const folders = (sets.get(account.id)?.list ?? []).filter((box) => !QUIET_ROLES.has(box.role ?? '') && box.role !== 'inbox');
            if (!folders.length) return null;
            return (
              <fieldset key={account.id} class="mail-settings-row mail-settings-checks" disabled={off || value.mutedAccounts.includes(account.id)}>
                <legend class="mail-settings-label">{account.name}</legend>
                {folders.map((box) => (
                  <Check
                    key={box.id}
                    label={mailboxName(box)}
                    checked={!value.mutedMailboxes.includes(box.id)}
                    disabled={off}
                    onChange={(on) => save({ mutedMailboxes: toggleIn(value.mutedMailboxes, box.id, !on) })}
                  />
                ))}
              </fieldset>
            );
          })}
        </SettingsGroup>
      )}
      <p class="mail-settings-hint mail-settings-footnote">{t('mail.settings.quietHoursHint')}</p>
    </>
  );
}
