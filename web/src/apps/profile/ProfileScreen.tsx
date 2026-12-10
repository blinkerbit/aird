// Profile at /profile/<page>, in the shell's settings frame (the same model as
// Mail's and Admin's settings): your account, password and security, where
// you're signed in, notifications, mail apps, mail and calendar, appearance.
// Every change is saved the moment it's made and says so.
import type { ComponentType } from 'preact';
import { useEffect } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { ErrorState, Skeleton } from '@kit/states';
import { navigate, t } from '@shell';
import { SettingsFrame } from '@shell/parts/settings';
import type { AccountOverview } from './api';
import { registerProfileIcons } from './icons';
import { AccountPage } from './pages/account';
import { AppPasswordsPage } from './pages/app-passwords';
import { AppearancePage } from './pages/appearance';
import { MailPage } from './pages/mail';
import { NotificationsPage } from './pages/notifications';
import { SecurityPage } from './pages/security';
import { SessionsPage } from './pages/sessions';
import { overview, overviewFailed, refreshOverview } from './state';

registerProfileIcons();

export interface ProfilePageProps {
  readonly account: AccountOverview;
}

interface PageDef {
  readonly id: string;
  readonly icon: string;
  readonly Page: ComponentType<ProfilePageProps>;
  /** Shown only when this says so. */
  readonly when?: (account: AccountOverview) => boolean;
}

const full = (account: AccountOverview) => !account.token;
const withMail = (account: AccountOverview) => !account.token && account.mail;

export const PROFILE_PAGES: readonly PageDef[] = [
  { id: 'account', icon: 'user', Page: AccountPage },
  { id: 'security', icon: 'shield', Page: SecurityPage, when: full },
  { id: 'sessions', icon: 'monitor-smartphone', Page: SessionsPage, when: full },
  { id: 'notifications', icon: 'bell', Page: NotificationsPage },
  { id: 'mail-apps', icon: 'key-round', Page: AppPasswordsPage, when: withMail },
  { id: 'mail-calendar', icon: 'mail', Page: MailPage, when: withMail },
  { id: 'appearance', icon: 'palette', Page: AppearancePage },
];

/** Old addresses of pages that now live elsewhere in Profile. */
// Older or shorter names. /profile/app-passwords, /profile/mail and
// /profile/recovery-email are also old POST-only form handlers: the server
// answers them with this app only when a session exists (a first visit gets
// 405), so the pages themselves live at addresses no old handler owns.
const MOVED: Readonly<Record<string, string>> = {
  'recovery-email': 'security',
  password: 'security',
  passkeys: 'security',
  'app-passwords': 'mail-apps',
  mail: 'mail-calendar',
};

export default function ProfileScreen({ params }: Readonly<RouteProps>) {
  const account = overview.value;
  const requested = params.page ?? null;

  useEffect(() => {
    void refreshOverview();
  }, []);

  useEffect(() => {
    const moved = requested ? MOVED[requested] : undefined;
    if (moved) navigate(`/profile/${moved}`, { replace: true });
  }, [requested]);

  const pages = account ? PROFILE_PAGES.filter((page) => !page.when || page.when(account)) : PROFILE_PAGES.filter((page) => !page.when);

  const render = (id: string) => {
    if (!account) {
      if (overviewFailed.value) return <ErrorState title={t('profile.loadFailed')} onRetry={() => void refreshOverview()} />;
      return <Skeleton lines={8} avatar />;
    }
    const page = pages.find((item) => item.id === id);
    return page ? <page.Page account={account} /> : null;
  };

  return (
    <SettingsFrame
      title={t('profile.title')}
      base="/profile"
      pages={pages.map((page) => ({ id: page.id, icon: page.icon, label: t(`profile.page.${page.id}`) }))}
      page={requested && MOVED[requested] ? MOVED[requested] : requested}
      render={render}
      class="profile-screen"
    />
  );
}
