// Notifications on every page: the bell's unread count. It is fetched on
// start, and again (debounced) after each live frame saying notifications
// changed; open lists fetch their first page on the same tick.
import { useEffect } from 'preact/hooks';
import { changes, followLive, followTopic, refreshUnread } from './data/store';

export default function NotificationsAlwaysOn() {
  useEffect(() => {
    followTopic();
    void refreshUnread();
    return followLive(() => {
      void refreshUnread();
      changes.value += 1;
    });
  }, []);
  return null;
}
