// Notifications: pushes on this device, what reaches Notifications and your
// devices per kind (notify.kinds), quiet hours for all of Aird (the
// notify.quiet_hours setting the server reads before every push), and where
// each section's own notification settings live. With the Planner on (flag
// 'planner'): a daily digest of tasks due and overdue, at a time you pick, in
// Aird and by email if you like (GET/PUT /api/next/planner/settings).
import { useEffect, useId, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import type { QuietHours } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { TimeField } from '@kit/datetime';
import { Check, Select, type ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { getSettings, putSettings } from '@shell/parts/planner';
import type { PlannerSettings } from '@lib/planner/types';
import type { PlainTime } from '@lib/time';
import { navigate, t, useMe, useSetting } from '@shell';
import { markSaved, saveSetting, SettingsGroup } from '@shell/parts/settings';
import { PushError, pushState, turnPushOff, turnPushOn, type PushState } from '../push';
import { problem } from './common';

export const QUIET_KEY = 'notify.quiet_hours';
const DEFAULT_QUIET = { start: '22:00', end: '07:00' } as const;
const DEFAULT_DIGEST = '08:00';

/** Per group: 'push' (in Aird and pushed), 'app' (in Aird only) or 'off'; a missing group means 'push' (docs/blinks-notifications-api.md). */
export const KINDS_KEY = 'notify.kinds';
export type KindMode = 'push' | 'app' | 'off';
type KindModes = Readonly<Record<string, KindMode>>;

interface KindGroup {
  readonly id: string;
  readonly icon: IconName;
  /** Mentions and calls push as Chat's settings say: here they only show or don't. */
  readonly onOff?: true;
  /** Always in Aird and pushed, and can't be muted (the server ignores any setting for it). */
  readonly always?: true;
}

export const KIND_GROUPS: readonly KindGroup[] = [
  { id: 'lists', icon: 'list-checks' },
  { id: 'mentions', icon: 'at-sign', onOff: true },
  { id: 'calls', icon: 'phone', onOff: true },
  { id: 'meetings', icon: 'video' },
  { id: 'calendar', icon: 'calendar-days' },
  { id: 'shares', icon: 'share' },
  { id: 'polls', icon: 'vote' },
];

/** With end-to-end encryption (the e2ee flag): new devices on the account and encryption resets (keys.device, keys.reset). */
export const SECURITY_GROUP: KindGroup = { id: 'security', icon: 'shield', always: true };

const MODES: readonly KindMode[] = ['push', 'app', 'off'];

function isMode(value: unknown): value is KindMode {
  return value === 'push' || value === 'app' || value === 'off';
}

/** The saved modes, whatever shape the setting came in. */
export function readKinds(value: unknown): KindModes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, KindMode] => isMode(entry[1])));
}

export function timeOf(text: string): PlainTime {
  const [hour = '0', minute = '0'] = text.split(':');
  return { hour: Number(hour) % 24, minute: Number(minute) };
}

export function textOf(time: PlainTime): string {
  return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`;
}

function zone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function NotificationsPage() {
  const who = useMe();
  const mail = who !== null && who.plugins['mail'] !== false;
  return (
    <>
      <DeviceGroup />
      <KindsGroup />
      {who?.flags['planner'] === true ? <DigestGroup /> : null}
      <QuietGroup />
      <SettingsGroup title={t('profile.notify.sections')} hint={t('profile.notify.sectionsHint')}>
        {mail ? (
          <div class="settings-row profile-link-row">
            <Icon name="mail" size={18} />
            <span>{t('profile.notify.mail')}</span>
            <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/mail/settings/notifications')}>
              {t('profile.notify.open')}
            </Button>
          </div>
        ) : null}
        <p class="settings-row settings-hint">{t('profile.notify.chat')}</p>
      </SettingsGroup>
    </>
  );
}

function DeviceGroup() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    pushState().then(setState, () => setState('unsupported'));
  }, []);

  const flip = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (on) await turnPushOn();
      else await turnPushOff();
      setState(on ? 'on' : 'off');
      markSaved();
      toast({ message: on ? t('profile.notify.deviceOn') : t('profile.notify.deviceOff'), tone: 'success' });
    } catch (failure) {
      if (failure instanceof PushError) {
        setError(t(`profile.notify.why.${failure.reason}`));
        if (failure.reason === 'denied') setState('denied');
      } else setError(problem(failure));
    } finally {
      setBusy(false);
    }
  };

  let note: string | null = null;
  if (state === 'unsupported') note = t('profile.notify.unsupported');
  else if (state === 'denied') note = t('profile.notify.denied');
  return (
    <SettingsGroup title={t('profile.notify.device')} hint={t('profile.notify.deviceHint')}>
      <div class="settings-row" aria-busy={busy || state === null}>
        <Check
          variant="switch"
          label={t('profile.notify.deviceSwitch')}
          description={note ?? undefined}
          checked={state === 'on'}
          disabled={busy || state === null || state === 'unsupported' || state === 'denied'}
          onChange={(on) => void flip(on)}
        />
      </div>
      {error ? (
        <p class="settings-error profile-outcome" role="alert">
          <Icon name="circle-alert" size={16} />
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}

interface ControlProps {
  readonly group: KindGroup;
  readonly mode: KindMode;
  readonly onMode: (mode: KindMode) => void;
  readonly label: string;
  readonly noteId: string;
  readonly options: ChoiceOption<KindMode>[];
}

function KindControl({ group, mode, onMode, label, noteId, options }: Readonly<ControlProps>) {
  // Security notices can't be turned off or muted: said, with nothing to press.
  if (group.always) return <span class="settings-item-sub shrink-0">{t('profile.kinds.always')}</span>;
  if (group.onOff) {
    return (
      <input
        type="checkbox"
        role="switch"
        class="toggle toggle-primary"
        aria-label={label}
        aria-describedby={noteId}
        checked={mode !== 'off'}
        // On is 'push', the default: whether they push is Chat's to say.
        onChange={(event) => onMode(event.currentTarget.checked ? 'push' : 'off')}
      />
    );
  }
  return <Select label={label} hideLabel size="sm" class="w-52 max-w-full shrink-0" options={options} value={mode} onChange={onMode} />;
}

function KindRow({ group, mode, onMode }: Readonly<{ group: KindGroup; mode: KindMode; onMode: (mode: KindMode) => void }>) {
  const noteId = useId();
  const label = t(`profile.kinds.${group.id}`);
  const options: ChoiceOption<KindMode>[] = MODES.map((value) => ({ value, label: t(`profile.kinds.mode.${value}`) }));
  return (
    <li class="settings-item">
      <Icon name={group.icon} size={18} class="text-fg-muted" />
      <div class="settings-item-main">
        <span>{label}</span>
        <span id={noteId} class="settings-item-sub">
          {t(group.onOff ? 'profile.kinds.chatNote' : `profile.kinds.${group.id}Hint`)}
        </span>
      </div>
      <KindControl group={group} mode={mode} onMode={onMode} label={label} noteId={noteId} options={options} />
    </li>
  );
}

function KindsGroup() {
  const [stored] = useSetting<unknown>(KINDS_KEY);
  const modes = readKinds(stored);
  const save = (group: string, mode: KindMode) => void saveSetting(KINDS_KEY, { ...modes, [group]: mode });
  const groups = useMe()?.flags['e2ee'] === true ? [...KIND_GROUPS, SECURITY_GROUP] : KIND_GROUPS;
  return (
    <SettingsGroup title={t('profile.kinds.title')} hint={t('profile.kinds.hint')}>
      <ul class="settings-list">
        {groups.map((group) => (
          <KindRow key={group.id} group={group} mode={modes[group.id] ?? 'push'} onMode={(mode) => save(group.id, mode)} />
        ))}
      </ul>
      <Button size="sm" variant="ghost" iconRight="chevron-right" class="self-start" onClick={() => navigate('/notifications')}>
        {t('profile.kinds.open')}
      </Button>
    </SettingsGroup>
  );
}

/** The Planner's daily digest: whether, when (in this browser's zone), and also by email. */
function DigestGroup() {
  const [settings, setSettings] = useState<PlannerSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const here = zone();
  const load = () => {
    setFailed(false);
    getSettings().then(setSettings, () => setFailed(true));
  };
  useEffect(load, []);

  const save = async (change: Partial<PlannerSettings>) => {
    if (!settings) return;
    const before = settings;
    // Shown at once; put back if the server says no. The zone is always this browser's.
    const next: PlannerSettings = { ...settings, ...change, zone: here };
    setSettings(next);
    setBusy(true);
    setError(null);
    try {
      setSettings(await putSettings(next));
      markSaved();
    } catch (failure) {
      setSettings(before);
      setError(problem(failure));
    } finally {
      setBusy(false);
    }
  };

  if (failed) {
    return (
      <SettingsGroup title={t('profile.digest.title')} hint={t('profile.digest.hint')}>
        <p class="settings-error profile-outcome" role="alert">
          <Icon name="circle-alert" size={16} />
          {t('profile.digest.loadFailed')}
        </p>
        <Button size="sm" variant="ghost" icon="refresh" class="self-start" onClick={load}>
          {t('profile.digest.retry')}
        </Button>
      </SettingsGroup>
    );
  }
  const on = settings?.digestTime != null;
  return (
    <SettingsGroup title={t('profile.digest.title')} hint={t('profile.digest.hint')}>
      <div class="settings-row" aria-busy={busy || settings === null}>
        <Check
          variant="switch"
          label={t('profile.digest.switch')}
          checked={on}
          disabled={settings === null}
          onChange={(next) => void save({ digestTime: next ? (settings?.digestTime ?? DEFAULT_DIGEST) : null })}
        />
      </div>
      {on && settings?.digestTime ? (
        <div class="settings-row profile-quiet-times">
          <TimeField
            label={t('profile.digest.time')}
            value={timeOf(settings.digestTime)}
            onValue={(time) => time && void save({ digestTime: textOf(time) })}
            step={30}
            size="sm"
          />
          <Check label={t('profile.digest.email')} checked={settings.digestEmail} onChange={(next) => void save({ digestEmail: next })} />
          <p class="settings-hint">
            {t('profile.quiet.zone', { zone: settings.zone || here })}
            {settings.zone && settings.zone !== here ? (
              <>
                {' '}
                <button type="button" class="link" onClick={() => void save({})}>
                  {t('profile.quiet.useHere', { zone: here })}
                </button>
              </>
            ) : null}
          </p>
        </div>
      ) : null}
      {error ? (
        <p class="settings-error profile-outcome" role="alert">
          <Icon name="circle-alert" size={16} />
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}

function QuietGroup() {
  const [quiet] = useSetting<QuietHours | null>(QUIET_KEY);
  const on = !!quiet && quiet.start !== quiet.end;
  const here = zone();
  const save = (next: QuietHours | null) => void saveSetting(QUIET_KEY, next);
  return (
    <SettingsGroup title={t('profile.quiet.title')} hint={t('profile.quiet.hint')}>
      <div class="settings-row">
        <Check
          variant="switch"
          label={t('profile.quiet.switch')}
          checked={on}
          onChange={(next) => save(next ? { ...DEFAULT_QUIET, timeZone: here } : null)}
        />
      </div>
      {on && quiet ? (
        <div class="settings-row profile-quiet-times">
          <TimeField
            label={t('profile.quiet.from')}
            value={timeOf(quiet.start)}
            onValue={(time) => time && save({ ...quiet, start: textOf(time), timeZone: quiet.timeZone ?? here })}
            step={30}
            size="sm"
          />
          <TimeField
            label={t('profile.quiet.until')}
            value={timeOf(quiet.end)}
            onValue={(time) => time && save({ ...quiet, end: textOf(time), timeZone: quiet.timeZone ?? here })}
            step={30}
            size="sm"
          />
          <p class="settings-hint">
            {t('profile.quiet.zone', { zone: quiet.timeZone ?? 'UTC' })}
            {quiet.timeZone && quiet.timeZone !== here ? (
              <>
                {' '}
                <button type="button" class="link" onClick={() => save({ ...quiet, timeZone: here })}>
                  {t('profile.quiet.useHere', { zone: here })}
                </button>
              </>
            ) : null}
          </p>
        </div>
      ) : null}
    </SettingsGroup>
  );
}
