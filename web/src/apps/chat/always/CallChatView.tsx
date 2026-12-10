// The thread shown in the call overlay: messages and the composer, no header.
import { useEffect, useMemo } from 'preact/hooks';
import { useSignal } from '@preact/signals';
import { Spinner } from '@kit/states';
import { t } from '@shell';
import { conversation, openThread, thread } from '../data/store';
import { startSync } from '../data/sync';
import { Composer } from '../ui/Composer';
import { MessageList } from '../ui/MessageList';
import { chatTarget } from '../ui/Thread';

export function CallChat({ convId }: Readonly<{ convId: string }>) {
  const data = useMemo(() => thread(convId), [convId]);
  const jump = useSignal('');
  useEffect(() => {
    startSync();
    void openThread(convId);
  }, [convId]);
  const c = conversation(convId);
  const target = useMemo(() => (c ? chatTarget(c) : null), [c]);
  if (!c || !target) return <Spinner label={t('chat.thread.loading')} />;
  return (
    <div class="chat-callchat">
      {data.status.value === 'ready' || data.messages.value.length ? <MessageList c={c} data={data} jump={jump} /> : <Spinner label={t('chat.thread.loading')} />}
      <Composer target={target} />
    </div>
  );
}
