// The ringing call, on every page: who is calling, Accept and Decline. The
// engine rings, signals and joins; Accept runs in the click itself so the
// browser lets the engine use the microphone and camera.
import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { Avatar } from '@kit/avatar';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { acceptCall, callState, declineCall, onCallState, type CallInvite, type CallState } from '@lib/legacy/chat/calls';
import { conversation, conversationName, memberName } from '../data/store';
import { e2eeFlag, isE2EChat } from '../e2ee/state';
import { acceptUrl, declineFallback, fallbackRing, silenceCall } from './runtime';

function callerName(invite: CallInvite): string {
  const c = conversation(invite.conversation_id);
  const label = invite.from_display_name?.trim();
  if (c?.kind === 'group') {
    return invite.from ? `${label || memberName(c, invite.from)} · ${conversationName(c)}` : conversationName(c);
  }
  return label || (c ? conversationName(c) : '') || invite.from || t('chat.call.someone');
}

function inviteOf(ring: Readonly<Record<string, unknown>> | null): CallInvite | null {
  if (!ring) return null;
  const text = (key: string): string => (typeof ring[key] === 'string' ? ring[key] : '');
  const label = text('from_display_name').trim();
  return { conversation_id: text('conversation_id'), call_id: text('call_id'), from: text('from'), ...(label ? { from_display_name: label } : {}), mode: text('mode') === 'video' ? 'video' : 'audio' };
}

export function IncomingCall() {
  const state = useSignal<CallState>(callState());
  useEffect(() => onCallState((next) => (state.value = next)), []);
  const engineInvite = state.value.phase === 'incoming' ? state.value.incoming : null;
  // Without the engine (it failed to load), the ring still shows; Accept reloads into /chat.
  const fallback = engineInvite ? null : fallbackRing.value;
  const invite = engineInvite ?? inviteOf(fallback);
  if (!invite) return null;
  const name = callerName(invite);
  const video = invite.mode === 'video';
  const decline = (): void => {
    if (fallback) {
      declineFallback(fallback);
      return;
    }
    silenceCall(invite.call_id);
    if (!declineCall(invite)) toast({ message: t('chat.call.notReady'), tone: 'error' });
  };
  const accept = (): void => {
    if (fallback) {
      globalThis.location.assign(acceptUrl(fallback));
      return;
    }
    // In the click itself: the engine asks for the microphone and camera now.
    if (!acceptCall(invite)) toast({ message: t('chat.call.notReady'), tone: 'error' });
  };
  return (
    <Dialog
      open
      onClose={decline}
      dismissable={false}
      size="sm"
      title={video ? t('chat.call.incomingVideo') : t('chat.call.incomingVoice')}
      initialFocus=".chat-ring-accept"
      class="chat-ring"
      footer={
        <>
          <Button variant="danger" icon="phone-off" onClick={decline}>
            {t('chat.call.decline')}
          </Button>
          <Button variant="primary" icon={video ? 'video' : 'phone'} class="chat-ring-accept" onClick={accept}>
            {t('chat.call.accept')}
          </Button>
        </>
      }
    >
      <div class="chat-ring-body" role="status" aria-live="assertive">
        <Avatar person={{ username: invite.from, name, avatarUrl: invite.from ? `/api/avatar/${encodeURIComponent(invite.from)}` : '' }} size={72} label="" />
        <p class="chat-ring-name">{name}</p>
        <p class="chat-ring-what">{video ? t('chat.call.isVideoCalling') : t('chat.call.isCalling')}</p>
        {/* An end-to-end chat's calls are end-to-end too (docs/build-notes/e2ee-built-H.md). */}
        {e2eeFlag() && isE2EChat(conversation(invite.conversation_id) ?? { id: invite.conversation_id }) ? <p class="chat-ring-e2ee">{t('chat.e2ee.ringLocked')}</p> : null}
      </div>
    </Dialog>
  );
}
