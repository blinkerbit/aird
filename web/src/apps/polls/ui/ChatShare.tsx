// Add a poll to a chat: it is pinned there, and $$<short name> mentions it.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t } from '@shell';

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
function str(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

interface Conversation {
  readonly id: string;
  readonly title: string;
}

export function ChatShare({ open, pollId, onClose }: Readonly<{ open: boolean; pollId: string; onClose: () => void }>) {
  const [conversations, setConversations] = useState<readonly Conversation[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosen, setChosen] = useState('');

  useEffect(() => {
    if (!open) return;
    const stop = new AbortController();
    setConversations(null);
    setFailed(false);
    getEngine()
      .http.get<unknown>('/api/chat/conversations', { signal: stop.signal })
      .then(
        (reply) => {
          const rows = isRaw(reply) && Array.isArray(reply['conversations']) ? reply['conversations'].filter(isRaw) : [];
          const found = rows
            .map((row) => ({ id: str(row['id']), title: str(row['title']) || str(row['name']) || str(row['peer_display_name']) || str(row['peer_username']) || t('polls.chat.untitled') }))
            .filter((row) => row.id);
          setConversations(found);
          setChosen(found[0]?.id ?? '');
        },
        () => {
          if (!stop.signal.aborted) setFailed(true);
        },
      );
    return () => stop.abort();
  }, [open]);

  const add = async () => {
    await getEngine().http.post(`/api/chat/conversations/${encodeURIComponent(chosen)}/refs`, { kind: 'poll', id: pollId });
    toast({ message: t('polls.chat.added'), tone: 'success' });
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('polls.chat.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('polls.cancel')}
          </Button>
          <Button variant="primary" disabled={!chosen} onClick={add} onError={() => toast({ message: t('polls.chat.failed'), tone: 'error' })}>
            {t('polls.chat.add')}
          </Button>
        </>
      }
    >
      {failed ? <p class="text-sm">{t('polls.chat.unavailable')}</p> : null}
      {!failed && conversations === null ? <Spinner size="sm" label={t('polls.chat.loading')} /> : null}
      {conversations && !conversations.length ? <p class="text-sm">{t('polls.chat.none')}</p> : null}
      {conversations?.length ? (
        <Select label={t('polls.chat.conversation')} value={chosen} onChange={setChosen} options={conversations.map((row) => ({ value: row.id, label: row.title }))} />
      ) : null}
    </Dialog>
  );
}
