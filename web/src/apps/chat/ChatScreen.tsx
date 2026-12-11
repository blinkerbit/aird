// The chat screen at /chat: the conversation list beside the open
// conversation (or Secure Chat room). Links keep the old forms:
// /chat?c=<conversation>, &call_action=… (handled by the call engine),
// ?attach=… / attachBatch=1 (files shared from elsewhere), plus
// ?secure=<room> and &m=<message> (jump to a message).
import { useSignal, useSignalEffect } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { Panes } from '@kit/layout';
import { EmptyState } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import { callState, onCallState, type CallState } from '@lib/legacy/chat/calls';
import { setSecurePage } from '@lib/legacy/chat/secret';
import { setDecryptUser } from './data/decrypt';
import { pendingShares, takeShares } from './data/share';
import { activeId, conversation, setMe } from './data/store';
import { startSync } from './data/sync';
import { ConversationList } from './ui/ConversationList';
import { installAttachBlob } from './ui/attach-blob';
import { composerFor } from './ui/composer-state';
import { SecureThread } from './ui/SecureThread';
import { bootSecure, secureViewing } from './ui/secure-state';
import { Thread } from './ui/Thread';

function pageUser(): string {
  const value = (globalThis as { __AIRD_CHAT_USER__?: unknown }).__AIRD_CHAT_USER__;
  return typeof value === 'string' ? value : '';
}

function useCallState(): CallState {
  const state = useSignal<CallState>(callState());
  useEffect(() => onCallState((next) => (state.value = next)), []);
  return state.value;
}

function ShareBanner() {
  const count = pendingShares.value.length;
  if (!count) return null;
  return (
    <div class="chat-share-banner" role="status">
      <span>{t('chat.screen.sharePick', { count })}</span>
      <Button size="sm" variant="ghost" onClick={() => (pendingShares.value = [])}>
        {t('chat.screen.shareCancel')}
      </Button>
    </div>
  );
}

/** Which chat screen set activeId (two chat tiles can be open). */
let activeOwner: object | null = null;

export default function ChatScreen({ query, live = true }: Readonly<RouteProps & { live?: boolean }>) {
  const who = useMe();
  const username = who?.user.username || pageUser();
  const convId = query['c'] ?? '';
  const secureId = query['secure'] ?? '';
  const jumpTo = query['m'] ?? '';
  const call = useCallState();

  useEffect(() => {
    setMe(username);
    setDecryptUser(username);
  }, [username]);

  useEffect(() => {
    startSync();
    void bootSecure();
  }, []);

  // Only the focused tile publishes the page the rest of the app acts on.
  // A background tile keeps its own conversation and must not clear the focused one.
  useEffect(() => {
    if (!live) return;
    const shared = takeShares(new URLSearchParams(globalThis.location.search));
    if (shared.length) pendingShares.value = shared;
    return setSecurePage({
      showList: () => navigate('/chat'),
      enterEnhancedSecure: () => {
        const room = secureViewing.peek();
        if (room) navigate(`/chat?secure=${encodeURIComponent(room)}`);
      },
      leaveEnhancedSecure: () => undefined,
      setReply: (id, quote) => {
        const room = secureViewing.peek();
        if (room) composerFor(`secure:${room}`).reply.value = { id, quote };
      },
      clearReply: () => {
        const room = secureViewing.peek();
        if (room) composerFor(`secure:${room}`).reply.value = null;
      },
    });
  }, [live]);

  useEffect(() => {
    if (!live) return;
    return installAttachBlob(() => {
      const room = secureViewing.peek();
      if (room) return `secure:${room}`;
      return activeId.peek() || null;
    });
  }, [live]);

  // The open conversation is what notifications and the call engine see. The
  // tile that set it clears it when it loses focus or closes, unless another
  // chat tile has set its own since.
  useEffect(() => {
    if (!live) return;
    const mine = {};
    activeOwner = mine;
    activeId.value = convId;
    return () => {
      if (activeOwner !== mine) return;
      activeOwner = null;
      if (activeId.peek() === convId) activeId.value = '';
    };
  }, [convId, live]);

  // Shared files go to the conversation picked next.
  useSignalEffect(() => {
    if (!pendingShares.value.length || !activeId.value) return;
    const target = composerFor(activeId.value);
    target.paths.value = [...target.paths.value, ...pendingShares.value];
    pendingShares.value = [];
  });

  let detail = null;
  if (secureId) detail = <SecureThread key={`s:${secureId}`} roomId={secureId} />;
  else if (convId) detail = <Thread key={`c:${convId}`} id={convId} jumpTo={jumpTo} call={call} />;
  const empty = (
    <EmptyState
      icon="message"
      title={conversation(convId) || !convId ? t('chat.screen.pickTitle') : t('chat.screen.missing')}
      body={t('chat.screen.pickBody')}
    />
  );
  return (
    <div class="chat-screen">
      <ShareBanner />
      <Panes
        class="chat-panes"
        list={<ConversationList activeId={convId} secureId={secureId} call={call} />}
        detail={detail}
        empty={empty}
      />
    </div>
  );
}
