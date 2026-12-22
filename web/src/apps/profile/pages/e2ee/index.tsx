// Profile → Security → End-to-end encryption (docs/e2ee-plan.md §2–3, §10),
// for people with the 'e2ee' flag: security.tsx loads this file only then.
//   off      what it is, and "Turn on" (the guide at /keys/setup);
//   pending  this device needs approving (/keys/approve);
//   on       devices, unlock methods, the recovery kit, key changes, safety
//            numbers, and what the server can still see.
// Its words are in the keys section's catalog, with every other E2EE word.
// A managed account (its admin can recover it: /api/me flags.e2eeManaged, or
// /api/keys/me managed) reads neutral words and no "nobody can get your
// encrypted things back" line (docs/e2ee-admin-recovery.md §7).
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { registerE2EEIcons } from '@kit/e2ee/icons';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import { SettingsGroup } from '@shell/parts/settings';
import { DevicesGroup } from './devices';
import { SafetyGroup } from './safety';
import { UnlockGroup } from './unlock';

registerE2EEIcons();

/** Whether this account is managed: its admin can approve a new device for it with the admin recovery kit. */
export function useManaged(lib: E2EELib | null): boolean {
  return useMe()?.flags['e2eeManaged'] === true || lib?.e2ee.me.value?.managed === true;
}

/** What stays readable to the server, said plainly (docs/e2ee-plan.md "What the server can still see"). */
const SERVER_SEES = ['who', 'when', 'sizes', 'readable', 'public', 'code'] as const;

/** The served build's fingerprint (scripts/build-web.mjs; checked from outside with scripts/verify-build.mjs). */
export function useBuildFingerprint(): string | null | undefined {
  const [fingerprint, setFingerprint] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    getEngine()
      .http.get<{ fingerprint?: unknown } | null>('/static/app/manifest.json', { cache: 'no-store' })
      .then((manifest) => {
        const value = manifest?.fingerprint;
        if (live) setFingerprint(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) ? value : null);
      })
      .catch(() => live && setFingerprint(null));
    return () => {
      live = false;
    };
  }, []);
  return fingerprint;
}

/** 64 hex digits in groups of four, so two people can read them to each other. */
const grouped = (hex: string): string => hex.replace(/(.{4})(?!$)/g, '$1 ');

function Fingerprint({ value }: Readonly<{ value: string | null }>) {
  if (!value) return <p class="e2ee-fingerprint">{t('keys.card.sees.fingerprintNone')}</p>;
  return (
    <p class="e2ee-fingerprint">
      {t('keys.card.sees.fingerprint')} <code data-testid="build-fingerprint">{grouped(value)}</code>
    </p>
  );
}

function ServerSeesGroup() {
  const fingerprint = useBuildFingerprint();
  return (
    <SettingsGroup title={t('keys.card.sees.title')} hint={t('keys.card.sees.hint')}>
      <ul class="e2ee-sees">
        {SERVER_SEES.map((item) => (
          <li key={item}>{t(`keys.card.sees.${item}`)}</li>
        ))}
      </ul>
      {fingerprint === undefined ? null : <Fingerprint value={fingerprint} />}
    </SettingsGroup>
  );
}

function StatusLine({ tone, icon, children }: Readonly<{ tone: 'on' | 'off' | 'waiting'; icon: string; children: string }>) {
  return (
    <p class={`e2ee-status is-${tone}`} role="status">
      <Icon name={icon} size={18} />
      <span>{children}</span>
    </p>
  );
}

export function E2EECard() {
  const [lib, setLib] = useState<E2EELib | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    setFailed(false);
    loadE2EE().then((loaded) => setLib(() => loaded), () => setFailed(true));
  };
  useEffect(load, []);

  const state = lib?.e2ee.state.value ?? 'disabled';
  const managed = useManaged(lib);
  if (failed || !lib || state === 'disabled') {
    return (
      <SettingsGroup title={t('keys.card.title')}>
        {failed ? <ErrorState title={t('keys.loadFailed')} onRetry={load} /> : <Skeleton lines={2} />}
      </SettingsGroup>
    );
  }

  if (state === 'off') {
    return (
      <SettingsGroup title={t('keys.card.title')} hint={t(managed ? 'keys.card.offHintManaged' : 'keys.card.offHint')}>
        <div class="settings-row e2ee-card-off">
          <StatusLine tone="off" icon="lock-open">
            {t('keys.card.off')}
          </StatusLine>
          <ul class="e2ee-sees">
            <li>{t(managed ? 'keys.card.offWhatManaged' : 'keys.card.offWhat')}</li>
            <li>{t('keys.card.offDevices')}</li>
            {managed ? null : <li>{t('keys.setup.why.noBackDoor')}</li>}
          </ul>
          <div class="settings-row-actions settings-row-actions-start">
            <Button variant="primary" icon="lock" onClick={() => navigate('/keys/setup')}>
              {t('keys.card.turnOn')}
            </Button>
          </div>
        </div>
      </SettingsGroup>
    );
  }

  if (state === 'locked' || state === 'pending') {
    return (
      <>
        <SettingsGroup title={t('keys.card.title')}>
          <div class="settings-row e2ee-card-off">
            <StatusLine tone="waiting" icon="clock">
              {t('keys.card.notApproved')}
            </StatusLine>
            <div class="settings-row-actions settings-row-actions-start">
              <Button variant="primary" icon="shield-check" onClick={() => navigate('/keys/approve')}>
                {t('keys.locked.approve')}
              </Button>
            </div>
          </div>
        </SettingsGroup>
        <ServerSeesGroup />
      </>
    );
  }

  return (
    <>
      <SettingsGroup title={t('keys.card.title')}>
        <StatusLine tone="on" icon="shield-check">
          {t('keys.card.on')}
        </StatusLine>
      </SettingsGroup>
      <DevicesGroup lib={lib} />
      <UnlockGroup lib={lib} managed={managed} />
      <SafetyGroup lib={lib} />
      <ServerSeesGroup />
    </>
  );
}
