// Where you're signed in: each browser and the Android app, with a way to
// sign any of them out, or all but this one.
import { useEffect, useState } from 'preact/hooks';
import { getEngine, readXsrfCookie } from '@engine';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { endOtherSessions, endSession, loadSessions, type AccountSession } from '../api';
import type { ProfilePageProps } from '../ProfileScreen';
import { agoText, problem, whenText } from './common';

const BROWSERS: readonly [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
const SYSTEMS: readonly [RegExp, string][] = [
  [/Android/, 'Android'],
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/** "Firefox on Linux", "Aird app on Android": what to call a session. */
export function deviceName(session: Pick<AccountSession, 'client' | 'device'>): string {
  const ua = session.device;
  const system = SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1];
  if (session.client === 'android') return t('profile.sessions.androidApp');
  const browser = BROWSERS.find(([pattern]) => pattern.test(ua))?.[1];
  if (browser && system) return t('profile.sessions.browserOn', { browser, system });
  if (browser || system) return browser ?? system ?? '';
  return ua ? t('profile.sessions.browser') : t('profile.sessions.unknown');
}

function deviceIcon(session: AccountSession): string {
  return session.client === 'android' || /Android|iPhone|iPad|Mobile/.test(session.device) ? 'smartphone' : 'laptop';
}

// Signing this device out does what the account menu's Sign out does
// (shell/frame.tsx, which sections can't call): forget this person's local data
// and cached pages, then POST /logout, which also ends the Aird account session.
async function signOutHere(): Promise<void> {
  try {
    await getEngine().wipe();
  } catch {
    // No engine on this page, or nothing stored: there is nothing to forget.
  }
  navigator.serviceWorker?.controller?.postMessage({ type: 'aird-clear-pages' });
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/logout';
  form.hidden = true;
  const xsrf = document.createElement('input');
  xsrf.type = 'hidden';
  xsrf.name = '_xsrf';
  xsrf.value = readXsrfCookie();
  form.append(xsrf);
  document.body.append(form);
  form.submit();
}

export function SessionsPage({ account }: Readonly<ProfilePageProps>) {
  const [items, setItems] = useState<readonly AccountSession[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    loadSessions().then(
      (data) => setItems(data.items),
      () => setFailed(true),
    );
  };
  useEffect(load, []);

  const end = async (session: AccountSession) => {
    if (session.current) {
      const ok = await confirmDialog({
        title: t('profile.sessions.endThisTitle'),
        body: t('profile.sessions.endThisBody'),
        confirmLabel: t('profile.sessions.signOut'),
        danger: true,
      });
      if (!ok) return;
      await signOutHere();
      return;
    }
    const result = await endSession(session.handle);
    if (result.signedOut) {
      // The list was stale and that was this device after all.
      await signOutHere();
      return;
    }
    setItems((list) => (list ?? []).filter((other) => other.handle !== session.handle));
    markSaved();
    toast({ message: t('profile.sessions.ended', { device: deviceName(session) }), tone: 'success' });
  };

  const endOthers = async () => {
    const ok = await confirmDialog({
      title: t('profile.sessions.endOthersTitle'),
      body: t('profile.sessions.endOthersBody'),
      confirmLabel: t('profile.sessions.endOthers'),
      danger: true,
    });
    if (!ok) return;
    const result = await endOtherSessions();
    setItems((list) => (list ?? []).filter((other) => other.current));
    markSaved();
    toast({ message: t('profile.sessions.endedOthers', { count: result.signedOut }), tone: 'success' });
  };

  let body;
  if (failed) body = <ErrorState title={t('profile.sessions.loadFailed')} onRetry={load} />;
  else if (!items) body = <Skeleton lines={4} />;
  else if (!items.length) body = <EmptyState icon="monitor-smartphone" title={t('profile.sessions.none')} />;
  else {
    body = (
      <ul class="settings-list profile-sessions">
        {items.map((session) => (
          <li key={session.handle} class={`settings-item${session.current ? ' is-current' : ''}`}>
            <Icon name={deviceIcon(session)} size={22} />
            <div class="settings-item-main">
              <span class="profile-session-name" title={session.device || undefined}>
                {deviceName(session)}
                {session.current ? <span class="profile-badge is-current">{t('profile.sessions.thisDevice')}</span> : null}
              </span>
              <span class="settings-item-sub">
                {[
                  session.ip ?? t('profile.sessions.noIp'),
                  session.lastActiveAt ? t('profile.sessions.active', { when: agoText(session.lastActiveAt) }) : '',
                  session.createdAt ? t('profile.sessions.since', { when: whenText(session.createdAt) }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
            <Button size="sm" variant={session.current ? 'ghost' : 'secondary'} icon="log-out" onClick={() => end(session)} onError={(failure) => toast({ message: problem(failure), tone: 'error' })}>
              {t('profile.sessions.signOut')}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  const others = (items ?? []).filter((session) => !session.current).length;
  return (
    <SettingsGroup
      title={t('profile.sessions.title')}
      hint={t('profile.sessions.hint')}
      actions={
        others > 0 ? (
          <Button size="sm" variant="soft" icon="log-out" onClick={endOthers} onError={(failure) => toast({ message: problem(failure), tone: 'error' })}>
            {t('profile.sessions.endOthers')}
          </Button>
        ) : undefined
      }
    >
      {account.password.kind === 'authentik' ? (
        <p class="settings-warning">
          <Icon name="info" size={16} />
          <span>{t('profile.sessions.authentikNote')}</span>
        </p>
      ) : null}
      {body}
    </SettingsGroup>
  );
}
