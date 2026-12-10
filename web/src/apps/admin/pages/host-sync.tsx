// OneDrive host backup: what it is doing, sync now, pause, and which folders
// go where. Uses the plugin's own /api/onedrive-host/* calls.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { Check, TextArea, TextField } from '@kit/field';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { attempt, Outcome, splitNames, toastProblem, whenText } from '../common';

interface HostStatus {
  readonly runtime: { readonly paused: boolean; readonly in_progress: boolean; readonly queued: number | readonly unknown[]; readonly failed: number | readonly unknown[] };
  readonly last_run: { readonly finished_at?: string | null; readonly status?: string; readonly error?: string | null } | null;
}
interface FolderMap {
  readonly id: number;
  readonly username: string;
  readonly local_path: string;
  readonly remote_path: string;
}
interface Rules {
  readonly paths: readonly string[] | null;
  readonly include_untracked: boolean;
  readonly include_aird_config: boolean;
  readonly sync_paused: boolean;
}

const http = () => getEngine().http;
const count = (value: number | readonly unknown[]) => (typeof value === 'number' ? value : value.length);

export function HostSync() {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [maps, setMaps] = useState<readonly FolderMap[]>([]);
  const [rules, setRules] = useState<Rules | null>(null);
  const load = () => {
    http().get<HostStatus>('/api/onedrive-host/status').then(setStatus, () => setStatus(null));
    http().get<{ readonly maps: readonly FolderMap[] }>('/api/onedrive-host/maps').then((data) => setMaps(data.maps), () => setMaps([]));
    http().get<Rules>('/api/onedrive-host/rules').then(setRules, () => setRules(null));
  };
  useEffect(load, []);

  if (!status || !rules) return <Skeleton lines={4} />;
  const run = status.last_run;
  return (
    <SettingsGroup title={t('admin.hostSync.title')} hint={t('admin.hostSync.hint')}>
      <p class="settings-row settings-hint">
        {status.runtime.in_progress ? t('admin.hostSync.running') : t('admin.hostSync.idle')}
        {' · '}
        {t('admin.hostSync.counts', { queued: count(status.runtime.queued), failed: count(status.runtime.failed) })}
        {run?.finished_at ? ` · ${t('admin.hostSync.lastRun', { when: whenText(run.finished_at), status: run.status ?? '' })}` : ''}
      </p>
      <div class="settings-row settings-row-actions">
        <Button
          variant="secondary"
          icon="refresh"
          onClick={async () => {
            await http().post('/api/onedrive-host/sync', {});
            toast({ message: t('admin.hostSync.started'), tone: 'success' });
            load();
          }}
          onError={toastProblem}
        >
          {t('admin.hostSync.syncNow')}
        </Button>
        <Button
          variant="ghost"
          icon="rotate-cw"
          onClick={async () => {
            await http().post('/api/onedrive-host/retry', {});
            load();
          }}
          onError={toastProblem}
        >
          {t('admin.hostSync.retry')}
        </Button>
      </div>
      <RulesForm rules={rules} onSaved={setRules} />
      <MapsList maps={maps} onChanged={load} />
    </SettingsGroup>
  );
}

function RulesForm({ rules, onSaved }: Readonly<{ rules: Rules; onSaved: (rules: Rules) => void }>) {
  const [paused, setPaused] = useState(rules.sync_paused);
  const [paths, setPaths] = useState((rules.paths ?? []).join('\n'));
  const [untracked, setUntracked] = useState(rules.include_untracked);
  const [config, setConfig] = useState(rules.include_aird_config);
  const [error, setError] = useState<string | null>(null);
  const save = () =>
    attempt(setError, async () => {
      // The server resets what a save leaves out, so every rule goes each time.
      onSaved(await http().put<Rules>('/api/onedrive-host/rules', { sync_paused: paused, paths: splitNames(paths), include_untracked: untracked, include_aird_config: config }));
      markSaved();
    });
  return (
    <div class="settings-row admin-form">
      <Check variant="switch" label={t('admin.hostSync.paused')} checked={paused} onChange={setPaused} />
      <TextArea label={t('admin.hostSync.paths')} value={paths} onValue={setPaths} maxRows={8} hint={t('admin.hostSync.pathsHint')} />
      <Check label={t('admin.hostSync.untracked')} checked={untracked} onChange={setUntracked} />
      <Check label={t('admin.hostSync.config')} checked={config} onChange={setConfig} />
      <Outcome error={error} />
      <div class="admin-form-foot">
        <Button variant="primary" icon="check" onClick={save}>
          {t('admin.save')}
        </Button>
      </div>
    </div>
  );
}

function MapsList({ maps, onChanged }: Readonly<{ maps: readonly FolderMap[]; onChanged: () => void }>) {
  const [local, setLocal] = useState('');
  const [remote, setRemote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () =>
    attempt(setError, async () => {
      await http().put('/api/onedrive-host/maps', { username: 'admin', local_path: local.trim(), remote_path: remote.trim() });
      setLocal('');
      setRemote('');
      markSaved();
      onChanged();
    });
  return (
    <div class="settings-row admin-form">
      <h3 class="admin-subtitle">{t('admin.hostSync.maps')}</h3>
      <ul class="settings-list">
        {maps.map((map) => (
          <li key={map.id} class="settings-item">
            <div class="settings-item-main">
              <code>{map.local_path}</code>
              <span class="settings-item-sub">→ {map.remote_path}</span>
            </div>
            <IconButton
              icon="trash"
              variant="ghost"
              size="sm"
              label={t('admin.hostSync.removeMap', { path: map.local_path })}
              onClick={async () => {
                await http().del('/api/onedrive-host/maps', { query: { id: map.id } });
                markSaved();
                onChanged();
              }}
              onError={toastProblem}
            />
          </li>
        ))}
      </ul>
      {maps.length ? null : <p class="settings-hint">{t('admin.hostSync.noMaps')}</p>}
      <div class="admin-inline-form">
        <TextField label={t('admin.hostSync.localPath')} value={local} onValue={setLocal} maxLength={2048} size="sm" />
        <TextField label={t('admin.hostSync.remotePath')} value={remote} onValue={setRemote} maxLength={2048} size="sm" />
        <Button variant="secondary" icon="plus" onClick={add} disabled={!local.trim() || !remote.trim()}>
          {t('admin.hostSync.addMap')}
        </Button>
      </div>
      <Outcome error={error} />
    </div>
  );
}
