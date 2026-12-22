// Add a poll to a chat: it is pinned there, and $$<short name> mentions it.
// An end-to-end chat's name is shown opened, and the card goes in sealed.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useMe } from '@shell';
import { isSealedPoll } from '../data/store';
import { chatName, postSealedCard, syncPollSpace } from '../e2ee/chat';

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
function str(value: unknown): string {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' ? value : '';
}

interface Conversation {
  readonly id: string;
  readonly title: string;
  /** The chat is end-to-end (its name may be sealed, and cards go in sealed). */
  readonly e2e: boolean;
}

function conversationOf(row: Raw): Conversation {
  return {
    id: str(row['id']),
    title: str(row['title']) || str(row['name']) || str(row['peer_display_name']) || str(row['peer_username']) || t('polls.chat.untitled'),
    e2e: row['e2ee'] === 'e2e',
  };
}

export function ChatShare({ open, pollId, question, onClose }: Readonly<{ open: boolean; pollId: string; question: string; onClose: () => void }>) {
  const me = useMe();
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
          const found = rows.map(conversationOf).filter((row) => row.id);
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
    const chat = conversations?.find((row) => row.id === chosen);
    if (chat?.e2e) {
      const who = me?.user.displayName || me?.user.username || '';
      // The sealed card first: it links the poll to the chat, so the step below posts no second card.
      await postSealedCard(chosen, { id: pollId, title: question }, { title: who, body: t('polls.chat.pushBody', { question }) });
    }
    await getEngine().http.post(`/api/chat/conversations/${encodeURIComponent(chosen)}/refs`, { kind: 'poll', id: pollId });
    if (isSealedPoll(pollId)) void syncPollSpace(pollId).catch(() => undefined);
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
        <Select label={t('polls.chat.conversation')} value={chosen} onChange={setChosen} options={conversations.map((row) => ({ value: row.id, label: row.e2e ? chatName(row.id, row.title) : row.title }))} />
      ) : null}
    </Dialog>
  );
}
