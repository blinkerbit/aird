// /notifications: every notification as a page. The frame's bell also shows
// this route beside the screen, with ?view=panel: then only the list, since
// the panel has its own title and close button.
import { useId } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { IconButton } from '@kit/button';
import { navigate, t } from '@shell';
import { NotificationList } from './ui/NotificationList';

export default function NotificationsScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  if (query['view'] === 'panel') return <NotificationList mode="panel" />;
  return (
    <section class="notif-screen" aria-labelledby={headingId}>
      <header class="notif-header">
        <h1 id={headingId} class="notif-heading">
          {t('notifications.title')}
        </h1>
        <IconButton icon="settings" label={t('notifications.settings')} variant="ghost" onClick={() => navigate('/profile/notifications')} />
      </header>
      <NotificationList mode="page" />
    </section>
  );
}
