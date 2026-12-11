// Chat beside any page (the old dock): a button that opens the side panel with
// the conversation list, then a conversation with its composer. Wide screens
// and pages other than /chat, once the app knows who is signed in. The button
// hides while that panel is open.
import { useSignal } from '@preact/signals';
import type { ComponentType } from 'preact';
import { useEffect } from 'preact/hooks';
import { useLocation } from 'preact-iso/router';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { openPanel, panel, sectionOpen, t, useMe } from '@shell';
import { dockId } from '../data/store';
import { useWide } from './media';
import { dockOpener, unreadTotal } from './runtime';

/** Loads the panel's content on first use, so pages without chat open stay light. */
function DockLoader() {
  const panel = useSignal<ComponentType | null>(null);
  const failed = useSignal(false);
  useEffect(() => {
    import('./DockPanel')
      .then((module) => {
        panel.value = module.default;
      })
      .catch(() => {
        failed.value = true;
      });
  }, []);
  const Panel = panel.value;
  if (Panel) return <Panel />;
  if (failed.value) return <p class="p-4 text-sm">{t('chat.dock.failed')}</p>;
  return <Spinner label={t('chat.dock.loading')} />;
}

export const DOCK_KEY = 'chat-dock';

export function openDock(convId = ''): void {
  dockId.value = convId;
  openPanel({
    key: DOCK_KEY,
    title: t('chat.dock.title'),
    render: () => <DockLoader />,
  });
}

export function Dock() {
  const who = useMe();
  const { path } = useLocation();
  const wide = useWide();
  const tiled = sectionOpen('chat');
  const available = who !== null && wide && !tiled && !(path === '/chat' || path.startsWith('/chat/'));
  const sideOpen = panel.value?.key === DOCK_KEY;
  useEffect(() => {
    dockOpener.value = available
      ? (convId: string) => {
          openDock(convId);
          return true;
        }
      : null;
  }, [available]);
  if (!available || sideOpen) return null;
  const unread = unreadTotal.value;
  return (
    <button type="button" class="chat-dock-fab" onClick={() => openDock()} aria-label={unread ? t('chat.dock.openUnread', { count: unread }) : t('chat.dock.open')}>
      <Icon name="message" size={22} />
      {unread ? (
        <span class="chat-dock-badge" aria-hidden="true">
          {unread > 99 ? '99+' : unread}
        </span>
      ) : null}
    </button>
  );
}
