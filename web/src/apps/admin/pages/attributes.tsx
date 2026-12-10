// User attributes: facts about a person that policies test (clearance,
// managed_device, groups). Stored as before at /admin/api/abac/user-attributes.
// Email is not one of them: it is changed on the person's Users page.
import { useEffect, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { deleteAttribute, loadAttributes, loadUsers, setAttribute, type UserAttribute } from '../api';
import { attempt, EngineNote, Outcome, toastProblem, useSubmitButton } from '../common';

const COMMON = [
  { key: 'clearance', values: 'public · internal · pii_authorized · admin' },
  { key: 'managed_device', values: 'true · false' },
  { key: 'groups', values: 'finance, engineering' },
] as const;

export function AttributesPage() {
  const [attrs, setAttrs] = useState<readonly UserAttribute[] | null>(null);
  const [people, setPeople] = useState<readonly string[]>([]);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadAttributes().then((data) => setAttrs(data.attrs), () => setFailed(true));
  };
  useEffect(() => {
    load();
    loadUsers().then((data) => setPeople(data.users.map((user) => user.username)), () => setPeople([]));
  }, []);

  if (failed) return <ErrorState title={t('admin.attributes.loadFailed')} onRetry={load} />;
  if (!attrs) return <Skeleton lines={6} />;

  const owners = [...new Set(attrs.map((attr) => attr.username))].sort((a, b) => a.localeCompare(b));
  return (
    <>
      <SettingsGroup title={t('admin.attributes.title')} hint={t('admin.attributes.hint')}>
        <EngineNote />
        {owners.length ? null : <p class="settings-row settings-hint">{t('admin.attributes.none')}</p>}
        {owners.map((owner) => (
          <div key={owner} class="settings-row admin-attr-owner">
            <h3 class="admin-subtitle">
              <Icon name="user" size={16} />
              {owner}
            </h3>
            <ul class="settings-list">
              {attrs
                .filter((attr) => attr.username === owner)
                .map((attr) => (
                  <li key={attr.id} class="settings-item">
                    <div class="settings-item-main">
                      <span>
                        <code>{attr.key}</code> = <code>{attr.value}</code>
                      </span>
                    </div>
                    <IconButton
                      icon="trash"
                      variant="ghost"
                      size="sm"
                      label={t('admin.attributes.remove', { key: attr.key, name: owner })}
                      onClick={async () => {
                        await deleteAttribute(owner, attr.key);
                        markSaved();
                        load();
                      }}
                      onError={toastProblem}
                    />
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </SettingsGroup>
      <SetForm people={people} onSaved={load} />
      <SettingsGroup title={t('admin.attributes.common')}>
        <ul class="settings-list">
          {COMMON.map((item) => (
            <li key={item.key} class="settings-item">
              <div class="settings-item-main">
                <code>{item.key}</code>
                <span class="settings-item-sub">{item.values}</span>
              </div>
            </li>
          ))}
        </ul>
      </SettingsGroup>
    </>
  );
}

function SetForm({ people, onSaved }: Readonly<{ people: readonly string[]; onSaved: () => void }>) {
  const [username, setUsername] = useState('');
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const owner = username || people[0] || '';
  const save = () =>
    attempt(setError, async () => {
      setDone(null);
      await setAttribute(owner.trim(), key.trim(), value.trim());
      setDone(t('admin.attributes.saved', { key: key.trim(), name: owner.trim() }));
      setKey('');
      setValue('');
      markSaved();
      onSaved();
    });
  return (
    <SettingsGroup title={t('admin.attributes.setTitle')} hint={t('admin.attributes.setHint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        {people.length ? (
          <Select label={t('admin.attributes.person')} value={owner} onChange={setUsername} options={people.map((name) => ({ value: name, label: name }))} />
        ) : (
          <TextField label={t('admin.attributes.person')} value={username} onValue={setUsername} maxLength={150} />
        )}
        <TextField label={t('admin.attributes.key')} value={key} onValue={setKey} maxLength={64} placeholder="clearance" />
        <TextField label={t('admin.attributes.value')} value={value} onValue={setValue} maxLength={255} placeholder="internal" />
        <Outcome error={error} done={done} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="check" onClick={save} disabled={!owner.trim() || !key.trim()}>
            {t('admin.attributes.set')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}
