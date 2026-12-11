// Chat's part of every page: badge, toasts, the ringing call, the dock, the
// chat dialogs and chat's actions (Send to chat, Message, …).
import { useSignalEffect } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { registerActions } from '@actions';
import { conversationsOnScreen, useMe } from '@shell';
import { chatActions } from '../actions';
import { activeId, dockId } from '../data/store';
import { ChatDialogHost } from '../ui/dialogs/host';
import '../ui/icons';
import { Dock } from './Dock';
import { IncomingCall } from './IncomingCall';
import { dockShown, keepViewingFresh, startAlways } from './runtime';

function pageUser(): string {
  const value = (globalThis as { __AIRD_CHAT_USER__?: unknown }).__AIRD_CHAT_USER__;
  return typeof value === 'string' ? value : '';
}

export default function ChatAlwaysOn() {
  const who = useMe();
  const username = who?.user.username || pageUser();
  // The shell mounts this once it knows who is signed in, so the plugins are known from the start.
  const oneDriveRestore = who?.plugins['onedrive_browser'] === true;
  useEffect(() => (username ? startAlways(username, { oneDriveRestore }) : undefined), [username, oneDriveRestore]);
  useEffect(() => registerActions(chatActions()), []);
  // What's on screen, for the call engine (old global) and the service worker.
  useSignalEffect(() => {
    const open = (dockShown.value && dockId.value) || activeId.value;
    // Chat tiles on screen count too (read as a signal, so a new tile reports at once).
    conversationsOnScreen();
    (globalThis as { __AIRD_OPEN_CHAT__?: string }).__AIRD_OPEN_CHAT__ = open;
    keepViewingFresh();
  });
  return (
    <>
      <IncomingCall />
      <Dock />
      <ChatDialogHost />
    </>
  );
}
