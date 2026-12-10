// Lists and polls linked to a conversation, as chips above the composer.
// A chip opens the item; its × unlinks it (after asking).
import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { navigate, t, useMe } from '@shell';
import { chatApi } from '../../data/api';
import { collabHref } from '../../data/collab';
import { collabTick } from '../../data/store';
import type { ChatRef } from '../../data/types';

export function CollabShelf({ convId }: Readonly<{ convId: string }>) {
  const refs = useSignal<readonly ChatRef[]>([]);
  const who = useMe();
  const plugins = who?.plugins ?? {};
  const enabled = plugins['lists'] === true || plugins['polls'] === true;
  const tick = collabTick.value;
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    chatApi
      .refs(convId)
      .then((data) => {
        if (live) refs.value = data.refs;
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [convId, tick, enabled]);
  const shown = refs.value.filter((r) => r.active !== false && (r.kind === 'list' || r.kind === 'poll'));
  if (!shown.length) return null;
  const unlink = async (ref: ChatRef): Promise<void> => {
    const ok = await confirmDialog({
      title: t('chat.shelf.removeTitle'),
      body: t('chat.shelf.removeBody', { name: ref.title || ref.token || ref.kind }),
      confirmLabel: t('chat.shelf.remove'),
      danger: true,
    });
    if (!ok) return;
    try {
      await chatApi.removeRefs(convId, [{ kind: ref.kind, id: ref.id }]);
      refs.value = refs.value.filter((r) => !(r.kind === ref.kind && r.id === ref.id));
    } catch (error) {
      toast({ message: error instanceof Error ? error.message : t('chat.msg.failed'), tone: 'error' });
    }
  };
  return (
    <ul class="chat-shelf" aria-label={t('chat.shelf.label')}>
      {shown.map((ref) => (
        <li key={`${ref.kind}:${ref.id}`} class="chat-chip chat-shelf-item">
          <button type="button" class="chat-shelf-open" onClick={() => navigate(collabHref(ref.kind, ref.id, ref.slug))}>
            <Icon name={ref.kind === 'poll' ? 'vote' : 'list-checks'} size={14} />
            <span class="chat-chip-name">{ref.title || ref.token || ref.kind}</span>
          </button>
          <IconButton icon="x" label={t('chat.shelf.removeNamed', { name: ref.title || ref.kind })} size="xs" variant="ghost" onClick={() => unlink(ref)} />
        </li>
      ))}
    </ul>
  );
}
