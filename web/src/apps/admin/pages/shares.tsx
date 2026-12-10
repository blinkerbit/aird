// Network shares: serve a folder over SMB or WebDAV with its own sign-in.
// Passwords are set here and never shown again.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { createShare, deleteShare, loadShares, toggleShare, type Share, type Shares } from '../api';
import { attempt, CopyRow, Outcome, toastProblem, useSubmitButton, Warning } from '../common';

type Protocol = 'smb' | 'webdav';

function mountCommand(share: Share, host: string): string {
  if (share.protocol === 'smb') return `smb://${share.username}@${host}:${share.port}/${share.name}`;
  return `http://${host}:${share.port}/`;
}

export function SharesPage() {
  const [data, setData] = useState<Shares | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadShares().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.shares.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={6} />;
  const none = !data.protocols.smb && !data.protocols.webdav;

  return (
    <>
      <SettingsGroup title={t('admin.shares.title')} hint={t('admin.shares.hint')}>
        {none ? <Warning>{t('admin.shares.noProtocol')}</Warning> : null}
        <ul class="settings-list">
          {data.shares.map((share) => (
            <ShareRow key={share.id} share={share} host={data.host} onChanged={load} />
          ))}
        </ul>
        {data.shares.length ? null : <p class="settings-row settings-hint">{t('admin.shares.none')}</p>}
      </SettingsGroup>
      {none ? null : <NewShare data={data} onMade={load} />}
    </>
  );
}

function ShareRow({ share, host, onChanged }: Readonly<{ share: Share; host: string; onChanged: () => void }>) {
  return (
    <li class="settings-item admin-share">
      <Icon name="hard-drive" size={20} />
      <div class="settings-item-main">
        <span class="admin-person-name">
          {share.name}
          <Chip size="sm" label={share.protocol === 'smb' ? 'SMB' : 'WebDAV'} />
          <Chip size="sm" label={share.running ? t('admin.shares.running') : t('admin.shares.stopped')} color={share.running ? 'green' : 'neutral'} />
          {share.readOnly ? <Chip size="sm" label={t('admin.shares.readOnly')} /> : null}
        </span>
        <span class="settings-item-sub">
          <code>{share.folderPath}</code> · {t('admin.shares.portUser', { port: share.port, user: share.username })}
        </span>
        {share.enabled ? <CopyRow label={t('admin.shares.address')} value={mountCommand(share, host)} /> : null}
      </div>
      <div class="settings-row-actions">
        <Button
          size="sm"
          variant="ghost"
          icon={share.enabled ? 'pause' : 'play'}
          onClick={async () => {
            const saved = await toggleShare(share.id, !share.enabled);
            markSaved();
            if (saved.share.enabled && !saved.started) toast({ message: t('admin.shares.notStarted'), tone: 'warning' });
            onChanged();
          }}
          onError={toastProblem}
        >
          {share.enabled ? t('admin.shares.stop') : t('admin.shares.start')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="trash"
          onClick={async () => {
            const ok = await confirmDialog({ title: t('admin.shares.deleteTitle', { name: share.name }), body: t('admin.shares.deleteBody'), confirmLabel: t('admin.delete'), danger: true });
            if (!ok) return;
            await deleteShare(share.id);
            markSaved();
            onChanged();
          }}
          onError={toastProblem}
        >
          {t('admin.delete')}
        </Button>
      </div>
    </li>
  );
}

function NewShare({ data, onMade }: Readonly<{ data: Shares; onMade: () => void }>) {
  const [name, setName] = useState('');
  const [folder, setFolder] = useState('');
  const [protocol, setProtocol] = useState<Protocol>(data.protocols.webdav ? 'webdav' : 'smb');
  const [port, setPort] = useState(protocol === 'smb' ? '4455' : '8443');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [readOnly, setReadOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const submit = useSubmitButton();
  const make = () =>
    attempt(setError, async () => {
      setDone(null);
      const made = await createShare({ name: name.trim(), folderPath: folder.trim(), protocol, port: Number(port), username: username.trim(), password, readOnly });
      setDone(made.started ? t('admin.shares.made', { name: made.share.name }) : t('admin.shares.madeStopped', { name: made.share.name }));
      setName('');
      setPassword('');
      markSaved();
      onMade();
    });
  return (
    <SettingsGroup title={t('admin.shares.newTitle')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <TextField label={t('admin.shares.name')} value={name} onValue={setName} maxLength={120} required />
        <TextField label={t('admin.shares.folder')} value={folder} onValue={setFolder} maxLength={2048} required placeholder="/srv/files/team" />
        <Select<Protocol>
          label={t('admin.shares.protocol')}
          value={protocol}
          onChange={(next) => {
            setProtocol(next);
            setPort(next === 'smb' ? '4455' : '8443');
          }}
          options={[
            { value: 'webdav', label: 'WebDAV', disabled: !data.protocols.webdav },
            { value: 'smb', label: 'SMB', disabled: !data.protocols.smb },
          ]}
        />
        <TextField label={t('admin.shares.port')} type="number" value={port} onValue={setPort} min={1} max={65535} />
        <TextField label={t('admin.shares.username')} value={username} onValue={setUsername} maxLength={128} autoComplete="off" required />
        <TextField label={t('admin.shares.password')} type="password" value={password} onValue={setPassword} autoComplete="new-password" required />
        <Check label={t('admin.shares.readOnly')} checked={readOnly} onChange={setReadOnly} />
        <Outcome error={error} done={done} />
        <div class="admin-form-foot">
          <Button ref={submit.ref} variant="primary" icon="plus" onClick={make}>
            {t('admin.shares.make')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}
