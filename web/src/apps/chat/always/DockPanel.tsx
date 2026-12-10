// The side panel's content: the list, or one conversation. Loaded when the
// panel first opens.
import { useEffect } from 'preact/hooks';
import { Button } from '@kit/button';
import { closePanel, navigate, t } from '@shell';
import { callState, onCallState, type CallState } from '@lib/legacy/chat/calls';
import { useSignal } from '@preact/signals';
import { dockId } from '../data/store';
import { startSync } from '../data/sync';
import { ConversationList } from '../ui/ConversationList';
import { Thread } from '../ui/Thread';
import { DOCK_KEY } from './Dock';
import { dockShown, keepViewingFresh } from './runtime';

export default function DockPanel() {
  const call = useSignal<CallState>(callState());
  useEffect(() => {
    startSync();
    dockShown.value = true;
    keepViewingFresh();
    const stop = onCallState((next) => (call.value = next));
    return () => {
      stop();
      dockShown.value = false;
      dockId.value = '';
    };
  }, []);
  useEffect(() => {
    keepViewingFresh();
  }, [dockId.value]);
  const id = dockId.value;
  if (!id) {
    return (
      <div class="chat-dock">
        <ConversationList activeId="" secureId="" call={call.value} onOpenConversation={(convId) => (dockId.value = convId)} />
        <div class="chat-dock-foot">
          <Button
            variant="link"
            size="sm"
            onClick={() => {
              closePanel(DOCK_KEY);
              navigate('/chat');
            }}
          >
            {t('chat.dock.openFull')}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div class="chat-dock">
      <Thread
        key={id}
        id={id}
        jumpTo=""
        call={call.value}
        onBack={() => (dockId.value = '')}
        onFull={() => {
          closePanel(DOCK_KEY);
          navigate(`/chat?c=${encodeURIComponent(id)}`);
        }}
      />
    </div>
  );
}
