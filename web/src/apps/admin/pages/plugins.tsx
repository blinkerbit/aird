// Plugins: who may use each one, and the settings of OneDrive and GitLab.
// /admin/plugins?p=<id> opens one plugin (the old page's deep link). Each
// plugin saves on its own, so one plugin's mistake can't undo another's.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Check, RadioGroup, Select, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import type { AdminPageProps } from '../AdminScreen';
import {
  loadPlugins,
  pollDeviceLogin,
  saveGitLab,
  saveOneDrive,
  saveOneDriveBrowser,
  savePluginAccess,
  startDeviceLogin,
  type AdminPlugin,
  type AdminPlugins,
  type DeviceLogin,
  type GitLabBoard,
  type GitLabSettings,
  type OneDriveSettings,
  type PluginScope,
} from '../api';
import { attempt, Outcome, toastProblem, useSubmitButton, Warning } from '../common';
import { HostSync } from './host-sync';

const BASE = '/admin/plugins';

export function PluginsPage({ query }: Readonly<AdminPageProps>) {
  const [data, setData] = useState<AdminPlugins | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadPlugins().then(setData, () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('admin.plugins.loadFailed')} onRetry={load} />;
  if (!data) return <Skeleton lines={8} />;

  const chosen = data.plugins.find((plugin) => plugin.id === query.p) ?? null;
  const replace = (plugin: AdminPlugin) => setData({ ...data, plugins: data.plugins.map((item) => (item.id === plugin.id ? plugin : item)) });

  if (chosen) {
    return (
      <>
        <div class="admin-back">
          <Button size="sm" variant="ghost" icon="arrow-left" onClick={() => navigate(BASE)}>
            {t('admin.plugins.all')}
          </Button>
        </div>
        <AccessForm key={chosen.id} plugin={chosen} usernames={data.usernames} onSaved={replace} />
        {chosen.id === 'onedrive' ? <OneDriveForm settings={data.onedrive} onSaved={(onedrive) => setData({ ...data, onedrive })} /> : null}
        {chosen.id === 'onedrive' && chosen.flagOn ? <HostSync /> : null}
        {chosen.id === 'onedrive_browser' ? <OneDriveBrowserForm value={data.onedriveBrowser} /> : null}
        {chosen.id === 'gitlab' ? <GitLabForm settings={data.gitlab} onSaved={(gitlab) => setData({ ...data, gitlab })} /> : null}
      </>
    );
  }

  return (
    <SettingsGroup title={t('admin.plugins.title')} hint={t('admin.plugins.hint')}>
      <ul class="settings-list">
        {data.plugins.map((plugin) => (
          <li key={plugin.id} class="settings-item admin-plugin">
            <a
              href={`${BASE}?p=${encodeURIComponent(plugin.id)}`}
              class="admin-plugin-link"
              onClick={(event) => {
                event.preventDefault();
                navigate(`${BASE}?p=${encodeURIComponent(plugin.id)}`);
              }}
            >
              <Icon name="puzzle" size={20} />
              <div class="settings-item-main">
                <span class="admin-person-name">
                  {plugin.label}
                  {plugin.flagOn ? null : <Chip size="sm" label={t('admin.plugins.flagOff')} />}
                  {plugin.available ? null : <Chip size="sm" label={t('admin.plugins.notInstalled')} color="amber" />}
                </span>
                <span class="settings-item-sub">{scopeText(plugin)}</span>
              </div>
              <Icon name="chevron-right" size={16} />
            </a>
          </li>
        ))}
      </ul>
    </SettingsGroup>
  );
}

function scopeText(plugin: AdminPlugin): string {
  if (plugin.scope === 'all') return t('admin.plugins.scopeAllShort');
  if (plugin.scope === 'users') return t('admin.plugins.scopeUsersShort', { count: plugin.usernames.length });
  return t('admin.plugins.scopeNoneShort');
}

function AccessForm({ plugin, usernames, onSaved }: Readonly<{ plugin: AdminPlugin; usernames: readonly string[]; onSaved: (plugin: AdminPlugin) => void }>) {
  const [scope, setScope] = useState<PluginScope>(plugin.scope);
  const [chosen, setChosen] = useState<readonly string[]>(plugin.usernames);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const names = [...new Set([...usernames, ...plugin.usernames])];
  const save = () =>
    attempt(setError, async () => {
      setDone(null);
      const saved = await savePluginAccess(plugin.id, scope, scope === 'users' ? chosen : []);
      markSaved();
      onSaved(saved.plugin);
      setDone(saved.unknown.length ? t('admin.plugins.savedUnknown', { names: saved.unknown.join(', ') }) : t('admin.plugins.saved'));
    });
  return (
    <SettingsGroup title={plugin.label} hint={plugin.audience === 'admin' ? t('admin.plugins.adminOnly') : t('admin.plugins.accessHint')}>
      {plugin.flagOn ? null : (
        <div class="settings-row settings-warning admin-warning">
          <Icon name="warning" size={16} />
          <span>{t('admin.plugins.flagOffBody')}</span>
          <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate(`/admin/overview#flag-${plugin.flag}`)}>
            {t('admin.plugins.flagLink')}
          </Button>
        </div>
      )}
      <div class="settings-row">
        <RadioGroup<PluginScope>
          label={t('admin.plugins.who')}
          value={scope}
          onChange={setScope}
          options={[
            { value: 'none', label: t('admin.plugins.scopeNone') },
            { value: 'all', label: t('admin.plugins.scopeAll') },
            { value: 'users', label: t('admin.plugins.scopeUsers') },
          ]}
        />
      </div>
      {scope === 'users' ? (
        <fieldset class="settings-row admin-checks admin-checks-scroll">
          <legend>{t('admin.plugins.people')}</legend>
          {names.map((name) => (
            <Check key={name} label={name} checked={chosen.includes(name)} onChange={(on) => setChosen(on ? [...chosen, name] : chosen.filter((other) => other !== name))} />
          ))}
        </fieldset>
      ) : null}
      <Outcome error={error} done={done} />
      <div class="settings-row admin-form-foot">
        <Button variant="primary" icon="check" onClick={save}>
          {t('admin.save')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

type AuthSource = OneDriveSettings['authSource'];

function OneDriveForm({ settings, onSaved }: Readonly<{ settings: OneDriveSettings; onSaved: (settings: OneDriveSettings) => void }>) {
  const [source, setSource] = useState<AuthSource>(settings.authSource);
  const [rootPath, setRootPath] = useState(settings.rootPath);
  const [minutes, setMinutes] = useState(String(settings.syncIntervalMinutes));
  const [clientId, setClientId] = useState(settings.clientId);
  const [tenant, setTenant] = useState(settings.tenant);
  const [envVar, setEnvVar] = useState(settings.tokenEnvVar);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const save = (clearToken = false) =>
    attempt(setError, async () => {
      const saved = await saveOneDrive({ authSource: source, rootPath, syncIntervalMinutes: Number(minutes), clientId, tenant, tokenEnvVar: envVar, ...(token ? { token } : {}), clearToken });
      setToken('');
      markSaved();
      onSaved(saved);
    });
  return (
    <SettingsGroup title={t('admin.onedrive.title')} hint={t('admin.onedrive.hint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <p class={`settings-hint admin-token-state${settings.tokenConfigured ? ' is-ok' : ''}`}>
          <Icon name={settings.tokenConfigured ? 'circle-check' : 'circle-alert'} size={14} />
          {settings.tokenStatus || (settings.tokenConfigured ? t('admin.onedrive.signedIn') : t('admin.onedrive.notSignedIn'))}
        </p>
        <Select<AuthSource>
          label={t('admin.onedrive.authSource')}
          value={source}
          onChange={setSource}
          options={[
            { value: 'device', label: t('admin.onedrive.sourceDevice') },
            { value: 'stored', label: t('admin.onedrive.sourceStored') },
            { value: 'env', label: t('admin.onedrive.sourceEnv') },
          ]}
        />
        <TextField label={t('admin.onedrive.clientId')} value={clientId} onValue={setClientId} maxLength={80} autoComplete="off" />
        <TextField label={t('admin.onedrive.tenant')} value={tenant} onValue={setTenant} maxLength={80} hint={t('admin.onedrive.tenantHint')} />
        {source === 'env' ? <TextField label={t('admin.onedrive.envVar')} value={envVar} onValue={setEnvVar} maxLength={64} /> : null}
        {source === 'stored' ? (
          <TextField label={t('admin.onedrive.token')} type="password" value={token} onValue={setToken} autoComplete="off" hint={settings.storedTokenSet ? t('admin.onedrive.tokenSet') : t('admin.onedrive.tokenMissing')} />
        ) : null}
        <TextField label={t('admin.onedrive.rootPath')} value={rootPath} onValue={setRootPath} maxLength={512} hint={t('admin.onedrive.rootPathHint')} />
        <TextField label={t('admin.onedrive.interval')} type="number" value={minutes} onValue={setMinutes} min={5} max={1440} hint={t('admin.onedrive.intervalHint')} />
        <Outcome error={error} />
        <div class="admin-form-foot">
          {settings.storedTokenSet ? (
            <Button variant="ghost" icon="trash" onClick={() => save(true)}>
              {t('admin.onedrive.clearToken')}
            </Button>
          ) : null}
          <Button ref={submit.ref} variant="primary" icon="check" onClick={() => save()}>
            {t('admin.save')}
          </Button>
        </div>
      </form>
      {source === 'device' ? <DeviceSignIn ready={!!settings.clientId} /> : null}
    </SettingsGroup>
  );
}

function DeviceSignIn({ ready }: Readonly<{ ready: boolean }>) {
  const [login, setLogin] = useState<DeviceLogin | null>(null);
  return (
    <div class="settings-row admin-device">
      {login?.state === 'pending' && login.userCode ? (
        <p>
          {t('admin.onedrive.deviceStep', { code: login.userCode })}{' '}
          <a href={login.verificationUrl} target="_blank" rel="noopener noreferrer">
            {login.verificationUrl}
          </a>
        </p>
      ) : null}
      {login?.state === 'done' ? <p class="admin-outcome-done">{t('admin.onedrive.deviceDone')}</p> : null}
      <div class="settings-row-actions">
        <Button variant="secondary" icon="key-round" disabled={!ready} onClick={async () => setLogin(await startDeviceLogin())} onError={toastProblem}>
          {t('admin.onedrive.deviceStart')}
        </Button>
        {login?.state === 'pending' ? (
          <Button
            variant="ghost"
            icon="refresh"
            onClick={async () => {
              const next = await pollDeviceLogin();
              if (next.state === 'done') {
                setLogin(next);
                markSaved();
              } else toast({ message: t('admin.onedrive.deviceWaiting'), tone: 'info' });
            }}
            onError={toastProblem}
          >
            {t('admin.onedrive.deviceCheck')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function OneDriveBrowserForm({ value }: Readonly<{ value: { readonly clientId: string; readonly tenant: string } }>) {
  const [clientId, setClientId] = useState(value.clientId);
  const [tenant, setTenant] = useState(value.tenant);
  const [error, setError] = useState<string | null>(null);
  const save = () =>
    attempt(setError, async () => {
      const saved = await saveOneDriveBrowser(clientId.trim(), tenant.trim());
      setTenant(saved.tenant);
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.onedriveBrowser.title')} hint={t('admin.onedriveBrowser.hint')}>
      <div class="admin-form">
        <TextField label={t('admin.onedrive.clientId')} value={clientId} onValue={setClientId} maxLength={80} autoComplete="off" />
        <TextField label={t('admin.onedrive.tenant')} value={tenant} onValue={setTenant} maxLength={80} hint={t('admin.onedrive.tenantHint')} />
        <Outcome error={error} />
        <div class="admin-form-foot">
          <Button variant="primary" icon="check" onClick={save}>
            {t('admin.save')}
          </Button>
        </div>
      </div>
    </SettingsGroup>
  );
}

/** A board while it is edited: rowId keys the row (boards have no id of their own). */
type BoardRow = GitLabBoard & { readonly rowId: number };
let nextRow = 1;
const row = (board: GitLabBoard): BoardRow => ({ ...board, rowId: nextRow++ });
const plain = ({ rowId: _rowId, ...board }: BoardRow): GitLabBoard => board;

function GitLabForm({ settings, onSaved }: Readonly<{ settings: GitLabSettings; onSaved: (settings: GitLabSettings) => void }>) {
  const [host, setHost] = useState(settings.defaultHost);
  const [source, setSource] = useState<GitLabSettings['tokenSource']>(settings.tokenSource);
  const [envVar, setEnvVar] = useState(settings.tokenEnvVar);
  const [token, setToken] = useState('');
  const [boards, setBoards] = useState<readonly BoardRow[]>(() => settings.boards.map(row));
  const [error, setError] = useState<string | null>(null);
  const change = (rowId: number, patch: Partial<GitLabBoard>) => setBoards(boards.map((board) => (board.rowId === rowId ? { ...board, ...patch } : board)));
  const save = (clearToken = false) =>
    attempt(setError, async () => {
      const saved = await saveGitLab({ defaultHost: host, tokenSource: source, tokenEnvVar: envVar, boards: boards.map(plain), ...(token ? { token } : {}), ...(clearToken ? { clearToken } : {}) });
      setToken('');
      setBoards(saved.boards.map(row));
      markSaved();
      onSaved(saved);
    });
  return (
    <SettingsGroup title={t('admin.gitlab.title')} hint={t('admin.gitlab.hint')}>
      <div class="admin-form">
        <p class={`settings-hint admin-token-state${settings.tokenConfigured ? ' is-ok' : ''}`}>
          <Icon name={settings.tokenConfigured ? 'circle-check' : 'circle-alert'} size={14} />
          {settings.tokenStatus || (settings.tokenConfigured ? t('admin.gitlab.tokenOk') : t('admin.gitlab.tokenMissing'))}
        </p>
        <TextField label={t('admin.gitlab.host')} value={host} onValue={setHost} maxLength={256} placeholder="https://gitlab.com" />
        <Select<GitLabSettings['tokenSource']>
          label={t('admin.gitlab.tokenSource')}
          value={source}
          onChange={setSource}
          options={[
            { value: 'env', label: t('admin.gitlab.sourceEnv') },
            { value: 'stored', label: t('admin.gitlab.sourceStored') },
          ]}
        />
        {source === 'env' ? <TextField label={t('admin.gitlab.envVar')} value={envVar} onValue={setEnvVar} maxLength={64} /> : null}
        {source === 'stored' ? <TextField label={t('admin.gitlab.token')} type="password" value={token} onValue={setToken} autoComplete="off" hint={settings.storedTokenSet ? t('admin.gitlab.tokenSet') : undefined} /> : null}
        <fieldset class="admin-boards">
          <legend>{t('admin.gitlab.boards')}</legend>
          {boards.map((board) => (
            <div key={board.rowId} class="admin-board">
              <TextField label={t('admin.gitlab.boardLabel')} value={board.label} onValue={(label) => change(board.rowId, { label })} maxLength={200} size="sm" />
              <TextField label={t('admin.gitlab.issuesProject')} value={board.issuesProject} onValue={(issuesProject) => change(board.rowId, { issuesProject })} maxLength={256} size="sm" placeholder="group/project" />
              <TextField label={t('admin.gitlab.codeProject')} value={board.codeProject} onValue={(codeProject) => change(board.rowId, { codeProject })} maxLength={256} size="sm" />
              <TextField label={t('admin.gitlab.boardHost')} value={board.host} onValue={(boardHost) => change(board.rowId, { host: boardHost })} maxLength={256} size="sm" />
              <TextField
                label={t('admin.gitlab.boardId')}
                type="number"
                value={board.boardId === null ? '' : String(board.boardId)}
                onValue={(text) => change(board.rowId, { boardId: text.trim() ? Number(text) : null })}
                size="sm"
              />
              <Button size="sm" variant="ghost" icon="trash" onClick={() => setBoards(boards.filter((other) => other.rowId !== board.rowId))}>
                {t('admin.gitlab.removeBoard')}
              </Button>
            </div>
          ))}
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setBoards([...boards, row({ label: '', host: '', issuesProject: '', codeProject: '', boardId: null })])}>
            {t('admin.gitlab.addBoard')}
          </Button>
        </fieldset>
        <Outcome error={error} />
        <div class="admin-form-foot">
          {settings.storedTokenSet ? (
            <Button variant="ghost" icon="trash" onClick={() => save(true)}>
              {t('admin.gitlab.clearToken')}
            </Button>
          ) : null}
          <Button variant="primary" icon="check" onClick={() => save()}>
            {t('admin.save')}
          </Button>
        </div>
      </div>
      {boards.length ? null : <Warning>{t('admin.gitlab.noBoards')}</Warning>}
    </SettingsGroup>
  );
}
