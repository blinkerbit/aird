// App passwords: how Outlook, Thunderbird and phone mail apps sign in to your
// Aird mailbox. Each is shown once when made; revoking one signs that app out.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { loadAppPasswords, makeAppPassword, revokeAppPassword, type AppPasswordList, type AppPasswordMade } from '../api';
import { CopyRow, dateText, Outcome, problem, useHoldReloads, useSubmitButton } from './common';

export function AppPasswordsPage() {
  const [data, setData] = useState<AppPasswordList | null>(null);
  const [failed, setFailed] = useState(false);
  const [made, setMade] = useState<AppPasswordMade | null>(null);
  useHoldReloads(made !== null);

  const load = () => {
    setFailed(false);
    loadAppPasswords().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('profile.apps.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={6} />;
  if (!data.hasMailbox) {
    return <EmptyState icon="mail" title={t('profile.apps.noMailbox')} body={t('profile.apps.noMailboxBody')} />;
  }

  return (
    <>
      <SettingsGroup title={t('profile.apps.title')} hint={t('profile.apps.hint')}>
        {data.login ? <CopyRow label={t('profile.apps.username')} value={data.login} /> : null}
        <div class="settings-row profile-link-row">
          <Icon name="circle-help" size={18} />
          <span>{t('profile.apps.servers')}</span>
          <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/help#mail-apps')}>
            {t('profile.apps.serversLink')}
          </Button>
        </div>
      </SettingsGroup>
      {made ? <MadeCard made={made} onClose={() => setMade(null)} /> : null}
      <NewPassword
        onMade={(next) => {
          setMade(next);
          load();
        }}
      />
      <SettingsGroup title={t('profile.apps.listTitle')}>
        {data.reachable ? null : (
          <p class="settings-row settings-warning">
            <Icon name="warning" size={16} />
            {t('profile.apps.unreachable')}
          </p>
        )}
        {data.items.length ? (
          <ul class="settings-list">
            {data.items.map((item) => (
              <li key={item.id} class="settings-item">
                <Icon name="key-round" size={20} />
                <div class="settings-item-main">
                  <span>{item.label || t('profile.apps.unnamed')}</span>
                  {item.createdAt ? <span class="settings-item-sub">{t('profile.apps.madeOn', { date: dateText(item.createdAt) })}</span> : null}
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="ban"
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: t('profile.apps.revokeTitle'),
                      body: t('profile.apps.revokeBody', { label: item.label || t('profile.apps.unnamed') }),
                      confirmLabel: t('profile.apps.revoke'),
                      danger: true,
                    });
                    if (!ok) return;
                    await revokeAppPassword(item.id);
                    setData({ ...data, items: data.items.filter((other) => other.id !== item.id) });
                    markSaved();
                    toast({ message: t('profile.apps.revoked', { label: item.label || t('profile.apps.unnamed') }), tone: 'success' });
                  }}
                  onError={(failure) => toast({ message: problem(failure), tone: 'error' })}
                >
                  {t('profile.apps.revoke')}
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p class="settings-row settings-hint">{t('profile.apps.none')}</p>
        )}
      </SettingsGroup>
    </>
  );
}

function NewPassword({ onMade }: Readonly<{ onMade: (made: AppPasswordMade) => void }>) {
  const [label, setLabel] = useState('');
  useHoldReloads(label.trim() !== '');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const make = async () => {
    setError(null);
    try {
      const made = await makeAppPassword(label.trim());
      setLabel('');
      markSaved();
      onMade(made);
    } catch (failure) {
      setError(problem(failure));
      throw failure;
    }
  };
  return (
    <SettingsGroup title={t('profile.apps.newTitle')}>
      <form class="settings-row profile-inline-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('profile.apps.label')} value={label} onValue={setLabel} maxLength={60} placeholder={t('profile.apps.labelPlaceholder')} />
        <Button ref={submit.ref} variant="primary" icon="plus" onClick={make}>
          {t('profile.apps.make')}
        </Button>
      </form>
      <Outcome error={error} />
    </SettingsGroup>
  );
}

function MadeCard({ made, onClose }: Readonly<{ made: AppPasswordMade; onClose: () => void }>) {
  return (
    <section class="settings-card profile-secret" aria-labelledby="profile-secret-title" role="status">
      <div class="settings-card-head">
        <Icon name="key-round" size={20} />
        <h2 id="profile-secret-title" class="settings-card-title">
          {t('profile.apps.madeTitle', { label: made.label })}
        </h2>
      </div>
      <div class="settings-card-body">
        <p class="settings-hint">{t('profile.apps.madeHint')}</p>
        <CopyRow label={t('profile.apps.password')} value={made.secret} />
        {made.login ? <CopyRow label={t('profile.apps.username')} value={made.login} /> : null}
      </div>
      <div class="settings-card-foot">
        <Button variant="primary" icon="check" onClick={onClose}>
          {t('profile.apps.madeDone')}
        </Button>
      </div>
    </section>
  );
}
