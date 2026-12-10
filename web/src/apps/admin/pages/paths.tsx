// User paths: a folder on this server shown in people's Files, for everyone
// or for the people picked.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { Check, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { createPath, deletePath, loadPaths, type PathMount } from '../api';
import { attempt, Outcome, toastProblem, useSubmitButton } from '../common';

export function PathsPage() {
  const [data, setData] = useState<{ readonly paths: readonly PathMount[]; readonly users: readonly string[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadPaths().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.paths.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={6} />;

  return (
    <>
      <SettingsGroup title={t('admin.paths.title')} hint={t('admin.paths.hint')}>
        <ul class="settings-list">
          {data.paths.map((path) => (
            <li key={path.id} class="settings-item">
              <Icon name="folder" size={20} />
              <div class="settings-item-main">
                <span class="admin-person-name">
                  {path.mountName}
                  <Chip size="sm" label={path.everyone ? t('admin.paths.everyone') : (path.username ?? '')} color={path.everyone ? 'blue' : 'neutral'} />
                  {path.writable ? null : <Chip size="sm" label={t('admin.paths.readOnly')} />}
                </span>
                <span class="settings-item-sub">
                  <code>{path.hostPath}</code>
                </span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon="trash"
                onClick={async () => {
                  const ok = await confirmDialog({ title: t('admin.paths.removeTitle', { name: path.mountName }), body: t('admin.paths.removeBody'), confirmLabel: t('admin.paths.remove'), danger: true });
                  if (!ok) return;
                  await deletePath(path.id);
                  markSaved();
                  load();
                }}
                onError={toastProblem}
              >
                {t('admin.paths.remove')}
              </Button>
            </li>
          ))}
        </ul>
        {data.paths.length ? null : <p class="settings-row settings-hint">{t('admin.paths.none')}</p>}
      </SettingsGroup>
      <NewPath users={data.users} onMade={load} />
    </>
  );
}

function NewPath({ users, onMade }: Readonly<{ users: readonly string[]; onMade: () => void }>) {
  const [hostPath, setHostPath] = useState('');
  const [mountName, setMountName] = useState('');
  const [everyone, setEveryone] = useState(true);
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [writable, setWritable] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const make = () =>
    attempt(setError, async () => {
      setDone(null);
      const made = await createPath({ hostPath: hostPath.trim(), mountName: mountName.trim(), everyone, usernames: chosen, writable });
      setDone(t('admin.paths.made', { name: made.mountName, count: made.created }));
      setHostPath('');
      setMountName('');
      markSaved();
      onMade();
    });
  return (
    <SettingsGroup title={t('admin.paths.newTitle')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.paths.hostPath')} value={hostPath} onValue={setHostPath} maxLength={2048} placeholder="/srv/shared/projects" hint={t('admin.paths.hostPathHint')} />
        <TextField label={t('admin.paths.mountName')} value={mountName} onValue={setMountName} maxLength={200} hint={t('admin.paths.mountNameHint')} />
        <Check variant="switch" label={t('admin.paths.forEveryone')} checked={everyone} onChange={setEveryone} />
        {everyone ? null : (
          <fieldset class="admin-checks admin-checks-scroll">
            <legend>{t('admin.paths.people')}</legend>
            {users.map((name) => (
              <Check key={name} label={name} checked={chosen.includes(name)} onChange={(on) => setChosen(on ? [...chosen, name] : chosen.filter((other) => other !== name))} />
            ))}
          </fieldset>
        )}
        <Check label={t('admin.paths.writable')} checked={writable} onChange={setWritable} />
        <Outcome error={error} done={done} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="plus" onClick={make}>
            {t('admin.paths.make')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}
