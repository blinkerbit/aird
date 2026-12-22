// Admin → Security: end-to-end encryption for the whole site (docs/e2ee-plan.md
// §2–3). The "require" switch makes everyone who hasn't turned it on go through
// the setup guide at their next sign-in; it stays off until the updated
// Android app is out. Devices not seen for some days drop off. The people list
// says who has turned it on, how many devices each has and when they were last
// seen: never keys or content (the server has none to show).
// Listed only while the 'e2ee' flag is on (AdminScreen). Its words are in the
// keys section's catalog, with every other E2EE word.
// Admin recovery (docs/e2ee-admin-recovery.md §7) is its own file, loaded only
// when GET /api/admin/keys/recovery answers: it is 404 while the operator's
// deploy setting is off, and then nothing of it shows. With it on, the hints
// above say that managed accounts can be recovered and other accounts can't.
import type { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { confirmDialog } from '@kit/dialog';
import { Check, SearchField, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton, Spinner } from '@kit/states';
import { getEngine } from '@engine';
import { loadStrings } from '@lib/i18n';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { errorStatus } from '../api';
import { Outcome, problem, whenText } from '../common';
import type { RecoveryInfo, RecoverySectionProps } from './recovery';

export interface KeysSettings {
  readonly require: boolean;
  readonly inactiveDays: number;
}

export interface KeysPerson {
  readonly user: string;
  readonly state: 'on' | 'off';
  readonly devices: number;
  /** ms, or null when never. */
  readonly lastSeen: number | null;
  readonly createdAt: number | null;
}

export const INACTIVE_MIN = 7;
export const INACTIVE_MAX = 3650;

const http = () => getEngine().http;
export const loadKeysSettings = () => http().get<KeysSettings>('/api/admin/keys/settings');
export const saveKeysSettings = (patch: Partial<KeysSettings>) => http().put<KeysSettings>('/api/admin/keys/settings', patch);
export const loadKeysPeople = async (): Promise<KeysPerson[]> => {
  const body = await http().get<KeysPerson[] | { people?: KeysPerson[] }>('/api/admin/keys/people');
  return Array.isArray(body) ? body : (body.people ?? []);
};
export const loadRecovery = () => http().get<RecoveryInfo>('/api/admin/keys/recovery');

/** Admin recovery as the server says: not there (404), there, or not known yet. */
type RecoveryProbe = { readonly state: 'loading' | 'off' | 'failed' } | { readonly state: 'on'; readonly info: RecoveryInfo };

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

function SettingsForm({ initial, recovery }: Readonly<{ initial: KeysSettings; recovery: boolean }>) {
  const [saved, setSaved] = useState(initial);
  const [days, setDays] = useState(String(initial.inactiveDays));
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: Partial<KeysSettings>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await saveKeysSettings(patch);
      setSaved(next);
      setDays(String(next.inactiveDays));
      markSaved();
    } catch (failure) {
      setError(problem(failure));
      setDays(String(saved.inactiveDays));
    } finally {
      setBusy(false);
    }
  };

  const flip = async (on: boolean) => {
    if (on) {
      // The switch shows on while the question is open, and goes back if it's cancelled.
      setAsking(true);
      const ok = await confirmDialog({
        title: t('keys.admin.requireOnTitle'),
        body: t('keys.admin.requireOnBody'),
        confirmLabel: t('keys.admin.requireOn'),
        danger: true,
      });
      setAsking(false);
      if (!ok) return;
    }
    await save({ require: on });
  };

  const commitDays = () => {
    const number = Number.parseInt(days, 10);
    if (!Number.isFinite(number)) {
      setDays(String(saved.inactiveDays));
      return;
    }
    const clamped = Math.min(INACTIVE_MAX, Math.max(INACTIVE_MIN, number));
    setDays(String(clamped));
    if (clamped !== saved.inactiveDays) void save({ inactiveDays: clamped });
  };

  return (
    <SettingsGroup title={t('keys.admin.title')} hint={t(recovery ? 'keys.admin.hintManaged' : 'keys.admin.hint')}>
      <div class="settings-row admin-flag">
        <Check variant="switch" label={t('keys.admin.require')} description={t('keys.admin.requireHint')} checked={asking || saved.require} onChange={(on) => void flip(on)} disabled={busy || asking} />
        {busy ? <Spinner size="xs" label={t('admin.saving')} /> : null}
      </div>
      <p class="settings-row settings-warning admin-warning" role="note">
        <Icon name="warning" size={16} />
        <span>{t('keys.admin.requireWarning')}</span>
      </p>
      <div class="settings-row settings-number">
        <TextField
          type="number"
          inputMode="numeric"
          label={t('keys.admin.inactive')}
          hint={t('keys.admin.inactiveHint')}
          value={days}
          min={INACTIVE_MIN}
          max={INACTIVE_MAX}
          onValue={setDays}
          onBlur={commitDays}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commitDays();
          }}
          trailing={<span class="settings-unit">{t('keys.admin.days')}</span>}
          size="sm"
          disabled={busy}
        />
      </div>
      <Outcome error={error} />
    </SettingsGroup>
  );
}

function PeopleList({ recovery }: Readonly<{ recovery: boolean }>) {
  const [people, setPeople] = useState<readonly KeysPerson[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const load = () => {
    setFailed(false);
    loadKeysPeople().then(setPeople, () => setFailed(true));
  };
  useEffect(load, []);

  let body;
  if (failed) body = <ErrorState title={t('keys.admin.peopleFailed')} onRetry={load} />;
  else if (!people) body = <Skeleton lines={5} />;
  else {
    const query = filter.trim().toLowerCase();
    const shown = query ? people.filter((person) => person.user.toLowerCase().includes(query)) : people;
    const on = people.filter((person) => person.state === 'on').length;
    body = (
      <>
        <div class="settings-row admin-pager">
          <p class="settings-hint">{t('keys.admin.count', { on, count: people.length })}</p>
          <SearchField label={t('keys.admin.filter')} hideLabel placeholder={t('keys.admin.filter')} value={filter} onValue={setFilter} size="sm" />
        </div>
        <div class="admin-table-wrap">
          <table class="admin-table">
            <thead>
              <tr>
                <th>{t('keys.admin.person')}</th>
                <th>{t('keys.admin.state')}</th>
                <th>{t('keys.admin.devices')}</th>
                <th>{t('keys.admin.lastSeen')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((person) => (
                <tr key={person.user}>
                  <td>{person.user}</td>
                  <td>
                    <span class={`e2ee-admin-state is-${person.state}`}>
                      <Icon name={person.state === 'on' ? 'lock' : 'lock-open'} size={14} />
                      {person.state === 'on' ? t('keys.admin.on') : t('keys.admin.off')}
                    </span>
                  </td>
                  <td>{person.state === 'on' ? person.devices : '–'}</td>
                  <td class="admin-nowrap">{person.lastSeen ? whenText(iso(person.lastSeen)) : t('keys.admin.never')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {shown.length ? null : <p class="settings-hint">{t('keys.admin.noMatch')}</p>}
      </>
    );
  }

  return (
    <SettingsGroup title={t('keys.admin.people')} hint={t(recovery ? 'keys.admin.peopleHintManaged' : 'keys.admin.peopleHint')}>
      {body}
    </SettingsGroup>
  );
}

/** The Admin recovery groups (./recovery), loaded on their own. */
function RecoveryLoader({ info }: Readonly<{ info: RecoveryInfo }>) {
  const [Section, setSection] = useState<ComponentType<RecoverySectionProps> | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    import('./recovery').then((module) => setSection(() => module.RecoverySection), () => setFailed(true));
  };
  useEffect(load, []);
  if (Section) return <Section initial={info} />;
  return (
    <SettingsGroup title={t('keys.recovery.title')}>{failed ? <ErrorState title={t('keys.recovery.loadFailed')} onRetry={load} /> : <Skeleton lines={3} />}</SettingsGroup>
  );
}

function useRecoveryProbe(): [RecoveryProbe, () => void] {
  const [probe, setProbe] = useState<RecoveryProbe>({ state: 'loading' });
  const load = () => {
    setProbe({ state: 'loading' });
    loadRecovery().then(
      (info) => setProbe({ state: 'on', info }),
      (failure: unknown) => setProbe({ state: errorStatus(failure) === 404 ? 'off' : 'failed' }),
    );
  };
  useEffect(load, []);
  return [probe, load];
}

export function SecurityPage() {
  const [settings, setSettings] = useState<KeysSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadKeysSettings().then(setSettings, () => setFailed(true));
  };
  useEffect(load, []);
  // The keys strings are a lazy catalog (lib/i18n LAZY).
  const [, setStrings] = useState(0);
  useEffect(() => {
    void loadStrings('keys').then(() => setStrings(1));
  }, []);
  const [recovery, retryRecovery] = useRecoveryProbe();
  const recoveryOn = recovery.state === 'on';
  return (
    <>
      {failed ? <ErrorState title={t('keys.admin.loadFailed')} onRetry={load} /> : null}
      {!failed && !settings ? <Skeleton lines={4} /> : null}
      {settings ? <SettingsForm initial={settings} recovery={recoveryOn} /> : null}
      <PeopleList recovery={recoveryOn} />
      {recovery.state === 'on' ? <RecoveryLoader info={recovery.info} /> : null}
      {recovery.state === 'failed' ? (
        <SettingsGroup title={t('keys.recovery.title')}>
          <ErrorState title={t('keys.recovery.loadFailed')} onRetry={retryRecovery} />
        </SettingsGroup>
      ) : null}
    </>
  );
}
