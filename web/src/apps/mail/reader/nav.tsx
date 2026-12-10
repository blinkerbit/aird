// Moving between messages from the reader: "3 of 120", and on phones a bar at
// the bottom with previous, reply, reply all, forward and next.
import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { IconButton } from '@kit/button';
import { t } from '@shell';

/** How many conversations (or messages) the list has in all, as the server counts them; null without a list. */
export const listTotal = signal<number | null>(null);

/** ListPane's hook-up: keep listTotal current while the list is shown. */
export function useListTotal(total: number): void {
  useEffect(() => {
    listTotal.value = total;
  }, [total]);
  useEffect(
    () => () => {
      listTotal.value = null;
    },
    [],
  );
}

/** Where the open message is in the list: 1-based place and the count, or null when it isn't listed. */
export function positionIn(listed: readonly string[], key: string, total: number | null): { readonly at: number; readonly of: number } | null {
  const index = listed.indexOf(key);
  if (index < 0) return null;
  return { at: index + 1, of: Math.max(total ?? 0, listed.length) };
}

/** "3 of 120" in the reader's toolbar. */
export function Position({ listed, rowKey }: Readonly<{ listed: readonly string[]; rowKey: string }>) {
  const place = positionIn(listed, rowKey, listTotal.value);
  if (!place) return null;
  return (
    <span class="mail-reader-position" aria-live="polite">
      {t('mail.reader.position', { at: place.at.toLocaleString(), of: place.of.toLocaleString() })}
    </span>
  );
}

interface PhoneBarProps {
  readonly prev: string | undefined;
  readonly next: string | undefined;
  readonly onOpen: (key: string | undefined) => void;
  readonly onReply: (mode: 'reply' | 'replyAll' | 'forward') => void;
}

/** On phones: previous, reply, reply all, forward and next along the bottom, in thumb reach. */
export function PhoneBar({ prev, next, onOpen, onReply }: PhoneBarProps) {
  return (
    <div class="mail-reader-phonebar" role="toolbar" aria-label={t('mail.reader.phoneBar')}>
      <IconButton icon="chevron-up" label={t('mail.reader.newer')} disabled={!prev} onClick={() => onOpen(prev)} />
      <IconButton icon="reply" label={t('mail.action.reply')} onClick={() => onReply('reply')} />
      <IconButton icon="reply-all" label={t('mail.action.replyAll')} onClick={() => onReply('replyAll')} />
      <IconButton icon="forward" label={t('mail.action.forward')} onClick={() => onReply('forward')} />
      <IconButton icon="chevron-down" label={t('mail.reader.older')} disabled={!next} onClick={() => onOpen(next)} />
    </div>
  );
}
