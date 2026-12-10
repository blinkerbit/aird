// Notifications: pushes on this device, quiet hours for all of Aird (the
// notify.quiet_hours setting the server reads before every push), and where
// each section's own notification settings live.
import { useEffect, useState } from 'preact/hooks';
import type { QuietHours } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { TimeField } from '@kit/datetime';
import { Check } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import type { PlainTime } from '@lib/time';
import { navigate, t, useMe, useSetting } from '@shell';
import { markSaved, saveSetting, SettingsGroup } from '@shell/parts/settings';
import { PushError, pushState, turnPushOff, turnPushOn, type PushState } from '../push';
import { problem } from './common';

export const QUIET_KEY = 'notify.quiet_hours';
const DEFAULT_QUIET = { start: '22:00', end: '07:00' } as const;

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
  const mail = who?.plugins['mail'] !== false && who?.uiNext['mail'] === 1;
  return (
    <>
      <DeviceGroup />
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
