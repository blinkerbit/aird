// Add a list to a chat: it shows there as a card that opens the list. An
// end-to-end chat's name is shown opened, and the card goes in sealed (its
// title readable only by the chat's people).
//
// Send a task to a chat (the Planner, a line's menu): the same picker posts a
// card of that one line, with a tick. It links nothing, so nobody in the chat
// gets the list: they see the task and whether it's done; only people who may
// change it can tick it. In an end-to-end chat the words go in sealed; from
// an end-to-end list into a plain chat no words go at all (the server never
// has them), and the picker says so.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { Select } from '@kit/field';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useMe } from '@shell';
import { chatName, postSealedCard } from '../e2ee/chat';
import type { ListRecord } from '../data/model';
import { isSealedList, nudge } from '../data/store';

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

/** One line sent on its own (the Planner): its id and its words as shown here. */
export interface LineToSend {
  readonly id: string;
  readonly title: string;
}

/** One row of /api/chat/conversations. */
function conversationOf(row: Raw): Conversation {
  return {
    id: str(row['id']),
    title: str(row['title']) || str(row['name']) || str(row['peer_display_name']) || str(row['peer_username']) || t('lists.chat.untitled'),
    e2e: row['e2ee'] === 'e2e',
  };
}

const cards = (conversationId: string) => `/api/chat/conversations/${encodeURIComponent(conversationId)}/cards`;

/** Why a line card couldn't go in (no keys on this device for an end-to-end chat). */
class NoKeys extends Error {}

/** Post the line's card: sealed in an end-to-end chat (its words, signed by this device), else the server names it. */
async function sendLine(chat: Conversation, line: LineToSend, who: string): Promise<void> {
  if (chat.e2e) {
    const title = line.title || t('lists.chat.aTask');
    const sent = await postSealedCard(chat.id, { kind: 'line', id: line.id, title }, { title: who, body: t('lists.chat.linePushBody', { title }) });
    if (!sent) throw new NoKeys();
    return;
  }
  await getEngine().http.post(cards(chat.id), { kind: 'line', id: line.id });
}

export function ChatShare({ open, listId, title, line = null, sealedList = false, onClose }: Readonly<{ open: boolean; listId: string; title: string; line?: LineToSend | null; sealedList?: boolean; onClose: () => void }>) {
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

  const who = me?.user.displayName || me?.user.username || '';
  const chat = conversations?.find((row) => row.id === chosen);

  const addList = async () => {
    if (chat?.e2e) {
      // The sealed card first: it links the list to the chat, so the step below posts no second card.
      await postSealedCard(chosen, { kind: 'list', id: listId, title }, { title: who, body: t('lists.chat.pushBody', { title: title || t('lists.untitled') }) });
    }
    await getEngine().http.post(`/api/chat/conversations/${encodeURIComponent(chosen)}/refs`, { kind: 'list', id: listId });
    // Who may open the list changed (its key follows, for an end-to-end list).
    void nudge([listId]).catch(() => undefined);
    toast({ message: t('lists.chat.added'), tone: 'success' });
    onClose();
  };

  const addLine = async () => {
    if (!chat || !line) return;
    await sendLine(chat, line, who);
    const where = chat.id;
    toast({ message: t('lists.chat.lineSent'), tone: 'success', action: { label: t('lists.chat.openChat'), run: () => navigate(`/chat?c=${encodeURIComponent(where)}`) } });
    onClose();
  };

  const failedLine = (error: unknown) => toast({ message: error instanceof NoKeys ? t('lists.chat.lineNeedsKeys') : t('lists.chat.lineFailed'), tone: 'error' });
  // From an end-to-end list into a plain chat the server would have to read the words: none go.
  const wordless = line !== null && sealedList && chat !== undefined && !chat.e2e;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={line ? t('lists.chat.lineTitle') : t('lists.chat.title')}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('lists.cancel')}
          </Button>
          {line ? (
            <Button variant="primary" icon="message" disabled={!chosen} onClick={addLine} onError={failedLine}>
              {t('lists.chat.send')}
            </Button>
          ) : (
            <Button variant="primary" disabled={!chosen} onClick={addList} onError={() => toast({ message: t('lists.chat.failed'), tone: 'error' })}>
              {t('lists.chat.add')}
            </Button>
          )}
        </>
      }
    >
      {line ? <p class="mb-2 text-sm text-fg-muted">{t('lists.chat.lineHint')}</p> : null}
      {failed ? <p class="text-sm">{t('lists.chat.unavailable')}</p> : null}
      {!failed && conversations === null ? <Spinner size="sm" label={t('lists.chat.loading')} /> : null}
      {conversations && !conversations.length ? <p class="text-sm">{t('lists.chat.none')}</p> : null}
      {conversations?.length ? (
        <Select label={t('lists.chat.conversation')} value={chosen} onChange={setChosen} options={conversations.map((row) => ({ value: row.id, label: row.e2e ? chatName(row.id, row.title) : row.title }))} />
      ) : null}
      {wordless ? <p class="mt-2 text-sm text-fg-muted">{t('lists.chat.lineWordless')}</p> : null}
    </Dialog>
  );
}

/** A line's "Send to chat" (the Planner): pick a chat and post the task's card there. */
export async function sendLineToChat(list: Pick<ListRecord, 'id' | 'title'>, line: LineToSend): Promise<void> {
  const sealedList = isSealedList(list.id);
  await openDialog<true>((slot) => (
    <ChatShare open={slot.open} listId={list.id} title={list.title} line={line} sealedList={sealedList} onClose={() => slot.done(null)} />
  ));
}
