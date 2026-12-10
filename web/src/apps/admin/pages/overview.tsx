// Overview (the old /admin page): switches, hosting, uploads, live
// connections, sign-in through Authentik, and the new app's health. Each part
// saves on its own, so one admin's form can't undo another's switch.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Check, RadioGroup, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import type { AdminPageProps } from '../AdminScreen';
import {
  loadHealth,
  saveSockets,
  saveSso,
  saveUpload,
  setFlag,
  setHosting,
  type AdminFlag,
  type AdminSettings,
  type AuthentikSso,
  type FlagGroup,
  type SocketLimits,
  type UploadLimits,
} from '../api';
import { attempt, Outcome, problem, splitNames, useSubmitButton } from '../common';
import { settings as settingsSignal } from '../state';

const update = (patch: Partial<AdminSettings>) => {
  if (settingsSignal.value) settingsSignal.value = { ...settingsSignal.value, ...patch };
};

export function OverviewPage({ settings }: Readonly<AdminPageProps>) {
  useEffect(() => {
    const hash = globalThis.location?.hash?.slice(1);
    if (hash) document.getElementById(hash)?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <>
      <SettingsGroup title={t('admin.overview.sections')} hint={t('admin.overview.sectionsHint')}>
        <div class="settings-row">
          <Button variant="secondary" icon="sparkles" iconRight="chevron-right" onClick={() => navigate('/next')}>
            {t('admin.overview.sectionsLink')}
          </Button>
        </div>
      </SettingsGroup>
      {(['instance', 'plugin', 'next'] as const).map((group) => (
        <FlagGroupView key={group} group={group} flags={settings.flags.filter((flag) => flag.group === group)} />
      ))}
      <HostingForm settings={settings} />
      <UploadForm settings={settings} />
      <SocketsForm sockets={settings.sockets} />
      <SsoForm sso={settings.authentik} />
      <Health />
    </>
  );
}

function FlagGroupView({ group, flags }: Readonly<{ group: FlagGroup; flags: readonly AdminFlag[] }>) {
  return (
    <SettingsGroup title={t(`admin.flags.${group}`)} hint={t(`admin.flags.${group}Hint`)}>
      {flags.map((flag) => (
        <FlagSwitch key={flag.name} flag={flag} />
      ))}
    </SettingsGroup>
  );
}

function flagLabel(name: string): string {
  const key = `admin.flag.${name}` as const;
  const text = t(key);
  return text === key ? name : text;
}

/** The text for *key*, or for *fallback* when there is none (a code this page doesn't know yet). */
function knownText(key: `admin.${string}`, fallback: `admin.${string}`): string {
  const text = t(key);
  return text === key ? t(fallback) : text;
}

/** Turning these on or off changes a lot at once: ask first. */
async function confirmed(name: string, on: boolean): Promise<boolean> {
  if (name === 'next_shell' && !on) return confirmDialog({ title: t('admin.flags.nextOffTitle'), body: t('admin.flags.nextOffBody'), confirmLabel: t('admin.flags.turnOff'), danger: true });
  if (name === 'abac_engine' && on) return confirmDialog({ title: t('admin.flags.abacOnTitle'), body: t('admin.flags.abacOnBody'), confirmLabel: t('admin.flags.turnOn') });
  return true;
}

function FlagSwitch({ flag }: Readonly<{ flag: AdminFlag }>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = async (on: boolean) => {
    if (!(await confirmed(flag.name, on))) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await setFlag(flag.name, on);
      const flags = settingsSignal.value?.flags.map((item) => (item.name === flag.name ? { ...item, on: saved.on } : item)) ?? [];
      update({ flags });
      markSaved();
      if (saved.notice) toast({ message: knownText(`admin.notice.${saved.notice}`, 'admin.notice.other'), tone: 'warning' });
    } catch (failure) {
      setError(problem(failure));
    } finally {
      setBusy(false);
    }
  };
  const hintKey = `admin.flagHint.${flag.name}` as const;
  const hint = t(hintKey);
  return (
    <div class="settings-row admin-flag" id={`flag-${flag.name}`}>
      <Check variant="switch" label={flagLabel(flag.name)} description={hint === hintKey ? undefined : hint} checked={flag.on} onChange={(on) => void change(on)} disabled={busy} />
      {busy ? <Spinner size="xs" label={t('admin.saving')} /> : null}
      {flag.needs ? <span class="settings-hint admin-flag-needs">{knownText(`admin.needs.${flag.needs}`, 'admin.needs.other')}</span> : null}
      <Outcome error={error} />
    </div>
  );
}

function HostingForm({ settings }: Readonly<{ settings: AdminSettings }>) {
  const [profile, setProfile] = useState(settings.hosting.profile);
  const [error, setError] = useState<string | null>(null);
  const save = () =>
    attempt(setError, async () => {
      const saved = await setHosting(profile);
      update({ hosting: saved.hosting, upload: saved.upload });
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.hosting.title')} hint={t('admin.hosting.hint')}>
      {settings.hosting.locked ? <p class="settings-row settings-hint">{t('admin.hosting.locked', { profile: t(`admin.hosting.${settings.hosting.effective}`) })}</p> : null}
      <div class="settings-row">
        <RadioGroup
          label={t('admin.hosting.profile')}
          value={profile}
          onChange={setProfile}
          options={settings.hosting.profiles.map((name) => ({ value: name, label: t(`admin.hosting.${name}`), description: t(`admin.hosting.${name}Hint`), disabled: settings.hosting.locked }))}
        />
      </div>
      <Outcome error={error} />
      <div class="settings-row admin-form-foot">
        <Button variant="primary" icon="check" onClick={save} disabled={settings.hosting.locked || profile === settings.hosting.profile}>
          {t('admin.hosting.apply')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

type UploadNumbers = Omit<UploadLimits, 'allowAllFileTypes'>;
const UPLOAD_FIELDS: readonly (keyof UploadNumbers)[] = ['maxFileSizeMb', 'singleRequestMaxMb', 'rangeChunkMb', 'rangeUploadConcurrency', 'wsChunkMb'];

function NumberField({ name, value, onValue }: Readonly<{ name: string; value: string; onValue: (value: string) => void }>) {
  return <TextField label={t(`admin.field.${name}`)} hint={t(`admin.fieldHint.${name}`)} type="number" value={value} onValue={onValue} min={0} size="sm" />;
}

function UploadForm({ settings }: Readonly<{ settings: AdminSettings }>) {
  const [values, setValues] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(UPLOAD_FIELDS.map((key) => [key, String(settings.upload[key])])));
  const [allowAll, setAllowAll] = useState(settings.upload.allowAllFileTypes);
  const [chosen, setChosen] = useState<readonly string[]>(settings.extensions.allowed);
  const [custom, setCustom] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const save = () =>
    attempt(setError, async () => {
      const numbers = Object.fromEntries(UPLOAD_FIELDS.map((key) => [key, Number(values[key])]));
      const extensions = [...new Set([...chosen, ...splitNames(custom)])];
      const saved = await saveUpload({ ...numbers, allowAllFileTypes: allowAll, extensions });
      update({ upload: saved.upload, extensions: saved.extensions, hosting: saved.hosting });
      setChosen(saved.extensions.allowed);
      setCustom('');
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.upload.title')} hint={t('admin.upload.hint')}>
      <form class="admin-form admin-grid" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        {UPLOAD_FIELDS.map((key) => (
          <NumberField key={key} name={key} value={values[key] ?? ''} onValue={(value) => setValues({ ...values, [key]: value })} />
        ))}
      </form>
      <div class="settings-row">
        <Check variant="switch" label={t('admin.upload.allowAll')} description={t('admin.upload.allowAllHint')} checked={allowAll} onChange={setAllowAll} />
      </div>
      {allowAll ? null : (
        <fieldset class="settings-row admin-checks admin-extensions">
          <legend>{t('admin.upload.types')}</legend>
          {settings.extensions.known.map((ext) => (
            <Check key={ext} size="sm" label={ext} checked={chosen.includes(ext)} onChange={(on) => setChosen(on ? [...chosen, ext] : chosen.filter((other) => other !== ext))} />
          ))}
          <TextField label={t('admin.upload.custom')} hint={t('admin.upload.customHint')} value={custom} onValue={setCustom} size="sm" placeholder=".heic .7z" />
        </fieldset>
      )}
      <Outcome error={error} />
      <div class="settings-row admin-form-foot">
        <Button ref={submit.ref} variant="primary" icon="check" onClick={save}>
          {t('admin.save')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

const SOCKET_FIELDS: readonly (keyof SocketLimits)[] = [
  'featureFlagsMaxConnections',
  'featureFlagsIdleTimeout',
  'fileStreamingMaxConnections',
  'fileStreamingIdleTimeout',
  'searchMaxConnections',
  'searchIdleTimeout',
];

function SocketsForm({ sockets }: Readonly<{ sockets: SocketLimits }>) {
  const [values, setValues] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(SOCKET_FIELDS.map((key) => [key, String(sockets[key])])));
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const save = () =>
    attempt(setError, async () => {
      const saved = await saveSockets(Object.fromEntries(SOCKET_FIELDS.map((key) => [key, Number(values[key])])));
      update({ sockets: saved.sockets });
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.sockets.title')} hint={t('admin.sockets.hint')}>
      <form class="admin-form admin-grid" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        {SOCKET_FIELDS.map((key) => (
          <NumberField key={key} name={key} value={values[key] ?? ''} onValue={(value) => setValues({ ...values, [key]: value })} />
        ))}
      </form>
      <Outcome error={error} />
      <div class="settings-row admin-form-foot">
        <Button ref={submit.ref} variant="primary" icon="check" onClick={save}>
          {t('admin.save')}
        </Button>
      </div>
    </SettingsGroup>
  );
}

function SsoForm({ sso }: Readonly<{ sso: AuthentikSso }>) {
  const [enabled, setEnabled] = useState(sso.enabled);
  const [localLogin, setLocalLogin] = useState(sso.localLogin);
  const [usernameHeader, setUsernameHeader] = useState(sso.usernameHeader);
  const [nameHeader, setNameHeader] = useState(sso.nameHeader);
  const [secret, setSecret] = useState('');
  const [logoutUrl, setLogoutUrl] = useState(sso.logoutUrl);
  const [passwordUrl, setPasswordUrl] = useState(sso.passwordUrl);
  const [error, setError] = useState<string | null>(null);
  const submit = useSubmitButton();
  const save = (clearSecret = false) =>
    attempt(setError, async () => {
      if (sso.localLogin && !localLogin) {
        const ok = await confirmDialog({ title: t('admin.sso.localOffTitle'), body: t('admin.sso.localOffBody'), confirmLabel: t('admin.flags.turnOff'), danger: true });
        if (!ok) return;
      }
      const saved = await saveSso({ enabled, localLogin, usernameHeader, nameHeader, logoutUrl, passwordUrl, ...(secret ? { secret } : {}), ...(clearSecret ? { clearSecret } : {}) });
      update({ authentik: saved });
      setSecret('');
      markSaved();
    });
  return (
    <SettingsGroup title={t('admin.sso.title')} hint={t('admin.sso.hint')}>
      <form class="admin-form" onSubmit={submit.onSubmit} onKeyDown={submit.onKeyDown} noValidate>
        <Check variant="switch" label={t('admin.sso.enabled')} description={t('admin.sso.enabledHint')} checked={enabled} onChange={setEnabled} />
        <Check variant="switch" label={t('admin.sso.localLogin')} description={t('admin.sso.localLoginHint')} checked={localLogin} onChange={setLocalLogin} />
        <TextField label={t('admin.sso.usernameHeader')} value={usernameHeader} onValue={setUsernameHeader} maxLength={128} />
        <TextField label={t('admin.sso.nameHeader')} value={nameHeader} onValue={setNameHeader} maxLength={128} />
        <TextField
          label={t('admin.sso.secret')}
          type="password"
          value={secret}
          onValue={setSecret}
          autoComplete="off"
          hint={sso.secretSet ? t('admin.sso.secretSet') : t('admin.sso.secretMissing')}
        />
        <TextField label={t('admin.sso.logoutUrl')} value={logoutUrl} onValue={setLogoutUrl} maxLength={512} />
        <TextField label={t('admin.sso.passwordUrl')} value={passwordUrl} onValue={setPasswordUrl} maxLength={512} hint={t('admin.sso.passwordUrlHint')} />
        <Outcome error={error} />
        <div class="admin-form-foot">
          {sso.secretSet ? (
            <Button variant="ghost" icon="trash" onClick={() => save(true)}>
              {t('admin.sso.clearSecret')}
            </Button>
          ) : null}
          <Button ref={submit.ref} variant="primary" icon="check" onClick={() => save()}>
            {t('admin.save')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}

function Health() {
  const [reports, setReports] = useState<readonly { readonly name: string; readonly data: Readonly<Record<string, unknown>> }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadHealth().then((data) => setReports(data.reports), () => setFailed(true));
  };
  useEffect(load, []);
  return (
    <SettingsGroup
      title={t('admin.health.title')}
      hint={t('admin.health.hint')}
      actions={
        <Button size="sm" variant="ghost" icon="refresh" onClick={load}>
          {t('admin.refresh')}
        </Button>
      }
    >
      {failed ? <Outcome error={t('admin.health.failed')} /> : null}
      {reports?.length === 0 ? <p class="settings-row settings-hint">{t('admin.health.none')}</p> : null}
      {reports?.map((report) => (
        <details key={report.name} class="settings-row admin-health">
          <summary>
            <Icon name="activity" size={16} />
            {report.name}
          </summary>
          <pre>{JSON.stringify(report.data, null, 2)}</pre>
        </details>
      ))}
    </SettingsGroup>
  );
}
