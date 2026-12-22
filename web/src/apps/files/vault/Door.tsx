// The way into Encrypted storage from the top of Files (only with the e2ee
// flag on). Light on purpose: it is in Files' first chunk; the area itself
// loads when it is opened.
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { useMe } from '@shell';

export function VaultDoor() {
  const flags = useMe()?.flags;
  if (flags?.['e2ee'] !== true) return null;
  return (
    <a class="vault-door" href="/files/.aird-vault">
      <Icon name="lock" size={18} class="vault-door-icon" />
      <span class="vault-door-main">
        <span class="vault-door-title">{t('files.vault.title')}</span>
        <span class="vault-door-hint">{t(flags['e2eeManaged'] === true ? 'files.vault.doorHintManaged' : 'files.vault.doorHint')}</span>
      </span>
      <Icon name="chevron-right" size={16} class="vault-door-go" />
    </a>
  );
}
