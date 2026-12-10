// Pick up to `max` chats to send something to (forward, send to chat): a filter
// box, then every chat I can post in, newest first. After sending, each row
// says how it went.
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { cx } from '@kit/cx';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState } from '@kit/states';
import { t } from '@lib/i18n';
import { conversations } from '../../data/store';
import type { Conversation } from '../../data/types';
import type { Outcome } from './base';
import { canPost, CheckRow, conversationPerson, ListPending, matches, nameOf, presenceOf, useChatList } from './shared';

export interface ConversationPickerProps {
  /** The chat it comes from, not offered. */
  readonly exclude?: string;
  readonly chosen: ReadonlySet<string>;
  readonly onChosen: (next: ReadonlySet<string>) => void;
  readonly max: number;
  readonly outcomes?: ReadonlyMap<string, Outcome> | null;
  /** While sending: nothing can change. */
  readonly busy?: boolean;
}

function OutcomeView({ outcome }: Readonly<{ outcome: Outcome }>): JSX.Element {
  if (outcome.ok) {
    return (
      <span class="chat-row-status text-fg-success">
        <Icon name="circle-check" size={16} />
        <span>{t('chat.dialog.sent')}</span>
      </span>
    );
  }
  return (
    <span class="chat-row-status text-fg-error">
      <Icon name="circle-x" size={16} />
      <span>{outcome.error || t('chat.dialog.notSent')}</span>
    </span>
  );
}

function subtitleOf(c: Conversation): string {
  if (c.kind === 'group') return t('chat.dialog.memberCount', { count: c.members.length });
  return `@${c.peer_username}`;
}

export function ConversationPicker({ exclude, chosen, onChosen, max, outcomes, busy = false }: Readonly<ConversationPickerProps>): JSX.Element {
  const [filter, setFilter] = useState('');
  const status = useChatList();
  const all = conversations.value.filter((c) => c.id !== exclude && canPost(c));
  const shown = all.filter((c) => matches(c, filter));
  const full = chosen.size >= max;
  const toggle = (id: string, on: boolean): void => {
    const next = new Set(chosen);
    if (on) next.add(id);
    else next.delete(id);
    onChosen(next);
  };

  let list: JSX.Element;
  if (!all.length && status !== 'ready') {
    list = <ListPending status={status} />;
  } else if (!all.length) {
    list = <EmptyState icon="message" title={t('chat.dialog.pickNone')} body={t('chat.dialog.pickNoneBody')} />;
  } else if (!shown.length) {
    list = <EmptyState icon="search" title={t('chat.dialog.pickNoMatch', { text: filter.trim() })} />;
  } else {
    list = (
      <ul class="chat-row-list" aria-label={t('chat.dialog.pickList')}>
        {shown.map((c) => {
          const on = chosen.has(c.id);
          const outcome = outcomes?.get(c.id);
          return (
            <CheckRow
              key={c.id}
              checked={on}
              disabled={busy || (full && !on)}
              onToggle={(checked) => toggle(c.id, checked)}
              person={conversationPerson(c)}
              presence={c.kind === 'dm' ? presenceOf(c.peer_username) : undefined}
              title={nameOf(c)}
              subtitle={subtitleOf(c)}
              trailing={outcome ? <OutcomeView outcome={outcome} /> : null}
            />
          );
        })}
      </ul>
    );
  }

  return (
    <div class="chat-pick">
      <SearchField label={t('chat.dialog.pickFilter')} placeholder={t('chat.dialog.pickFilter')} value={filter} onValue={setFilter} size="sm" />
      <p class={cx('chat-pick-count', full && 'text-fg-warning')} aria-live="polite">
        {t(full ? 'chat.dialog.pickFull' : 'chat.dialog.pickCount', { count: chosen.size, max })}
      </p>
      {list}
    </div>
  );
}
