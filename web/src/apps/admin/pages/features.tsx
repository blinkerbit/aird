// One row per person, one switch per feature. Each flip saves on its own.
import { useEffect, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { Check } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { loadFeatures, saveFeature, type AdminFeatureUser, type FeatureName } from '../api';
import { toastProblem } from '../common';

const MAIL = ['mailReceive', 'mailSend', 'mailbox'] as const satisfies readonly FeatureName[];
const REST: readonly { readonly feature: FeatureName; readonly icon: IconName }[] = [
  { feature: 'chat', icon: 'message' },
  { feature: 'files', icon: 'folder' },
];
const MAIL_ICON: Readonly<Record<(typeof MAIL)[number], IconName>> = {
  mailReceive: 'inbox',
  mailSend: 'send',
  mailbox: 'mail',
};

export function FeaturesPage() {
  const [users, setUsers] = useState<readonly AdminFeatureUser[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    loadFeatures().then((data) => setUsers(data.users), () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.features.loadFailed')} onRetry={load} />;
  if (!users) return <Skeleton lines={8} />;

  const flip = (user: AdminFeatureUser, feature: FeatureName, enabled: boolean) => {
    const previous = user.features[feature];
    setUsers((list) => list?.map((item) => (item.id === user.id ? { ...item, features: { ...item.features, [feature]: enabled } } : item)) ?? null);
    saveFeature(user.username, feature, enabled).then(
      (saved) => {
        markSaved();
        setUsers((list) => list?.map((item) => (item.id === saved.id ? saved : item)) ?? null);
      },
      (error: unknown) => {
        setUsers((list) => list?.map((item) => (item.id === user.id ? { ...item, features: { ...item.features, [feature]: previous } } : item)) ?? null);
        toastProblem(error);
      },
    );
  };

  return (
    <SettingsGroup title={t('admin.features.title')} hint={t('admin.features.hint')}>
      <div class="settings-row">
        <table class="admin-features">
          <thead>
            <tr>
              <th rowSpan={2}>{t('admin.features.person')}</th>
              <th class="admin-features-group" colSpan={MAIL.length}>
                <span class="admin-features-head">
                  <Icon name="mail" size={16} />
                  {t('admin.features.mail')}
                </span>
              </th>
              {REST.map((column) => (
                <th key={column.feature} rowSpan={2}>
                  <span class="admin-features-head">
                    <Icon name={column.icon} size={16} />
                    {t(`admin.features.${column.feature}`)}
                  </span>
                </th>
              ))}
            </tr>
            <tr>
              {MAIL.map((feature) => (
                <th key={feature}>
                  <span class="admin-features-head">
                    <Icon name={MAIL_ICON[feature]} size={16} />
                    <span>
                      {t(`admin.features.${feature}`)}
                      <span class="admin-features-hint">{t(`admin.features.${feature}Hint`)}</span>
                    </span>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id}>
                <th scope="row">{user.displayName || user.username}</th>
                {[...MAIL, ...REST.map((column) => column.feature)].map((feature) => (
                  <td key={feature}>
                    <Check
                      variant="switch"
                      size="sm"
                      label={t('admin.features.switch', { feature: t(`admin.features.${feature}`), name: user.displayName || user.username })}
                      checked={user.features[feature]}
                      onChange={(enabled) => flip(user, feature, enabled)}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SettingsGroup>
  );
}
