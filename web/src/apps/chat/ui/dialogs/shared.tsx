// What the chat dialogs share: error wording, who is signed in, people and
// conversation avatars, a tick-box row, and the people search for pickers.
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { MessageKey } from '@contracts/ui';
import type { PersonRef } from '@contracts/wire.generated';
import { isEngineError, type EngineErrorCode } from '@engine';
import { Avatar, type Presence } from '@kit/avatar';
import { ErrorState, Spinner } from '@kit/states';
import { cx } from '@kit/cx';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { avatarUrl, chatApi } from '../../data/api';
import { conversationName, conversations, listError, listStatus, loadList, me, presence, reloadListSoon, upsertConversation, type LoadStatus } from '../../data/store';
import type { Conversation, Member, UserHit } from '../../data/types';
import { photoUrl } from '../../e2ee/state';

/** Who is signed in. The chat screen sets `me`; other pages may not have yet. */
export function whoAmI(): string {
  if (me.value) return me.value;
  const fromPage = (globalThis as { __AIRD_CHAT_USER__?: unknown }).__AIRD_CHAT_USER__;
  return typeof fromPage === 'string' ? fromPage : '';
}

const PLAIN_ERRORS: Partial<Record<EngineErrorCode, MessageKey>> = {
  offline: 'chat.dialog.errorOffline',
  timeout: 'chat.dialog.errorTimeout',
  auth_expired: 'chat.dialog.errorSignedOut',
  rate_limited: 'chat.dialog.errorBusy',
};

/** What to say when a request failed: the server's own words, or a plain reason. */
export function errorText(error: unknown): string {
  if (isEngineError(error)) {
    const plain = PLAIN_ERRORS[error.code];
    if (plain) return t(plain);
  }
  const message = error instanceof Error ? error.message : '';
  if (!message || message.startsWith('HTTP ')) return t('core.error.generic');
  return message;
}

/** The conversation's name as this person sees it. */
export function nameOf(c: Conversation): string {
  return conversationName(c, whoAmI());
}

export function personOf(username: string, name?: string): PersonRef {
  return { username, name: name || username, avatarUrl: avatarUrl(username) };
}

/** The face of a conversation: the group's photo, or the other person's. */
export function conversationPerson(c: Conversation): PersonRef {
  const photo = c.avatar_url ? photoUrl(c.avatar_url) : '';
  if (c.kind === 'group') return { name: nameOf(c), ...(photo ? { avatarUrl: photo } : {}) };
  return personOf(c.peer_username, c.peer_display_name || c.peer_username);
}

/** Online or offline, from live presence first; undefined when unknown. */
export function presenceOf(username: string, member?: Member): Presence | undefined {
  const live = presence.value.get(username) ?? member?.online;
  if (live === undefined) return undefined;
  return live ? 'online' : 'offline';
}

/** A chat I can send into: not a request waiting on either side. */
export function canPost(c: Conversation): boolean {
  return !c.request;
}

/** Whether a conversation matches the filter text (name, usernames, member names). */
export function matches(c: Conversation, text: string): boolean {
  const needle = text.trim().toLocaleLowerCase();
  if (!needle) return true;
  const haystack = [nameOf(c), c.peer_username, ...c.members.flatMap((m) => [m.username, m.display_name ?? ''])];
  return haystack.some((part) => part.toLocaleLowerCase().includes(needle));
}

/**
 * The chat list, loading it if this page hasn't yet (a dialog opened from
 * another section). Returns where loading stands.
 */
export function useChatList(): LoadStatus {
  useEffect(() => {
    if (listStatus.peek() === 'idle') void loadList();
  }, []);
  return listStatus.value;
}

/** Instead of a list while the chat list loads, or after it failed to. */
export function ListPending({ status }: Readonly<{ status: LoadStatus }>): JSX.Element {
  if (status === 'error') return <ErrorState title={t('chat.dialog.listFailed')} body={listError.value} onRetry={() => loadList()} />;
  return (
    <div class="chat-list-pending">
      <Spinner label={t('chat.dialog.listLoading')} />
    </div>
  );
}

/** Show a conversation the server just made, and reload the list for the rest. */
export function rememberConversation(c: Conversation): void {
  if (Array.isArray(c.members)) upsertConversation(c);
  reloadListSoon(0);
}

export function personHit(user: UserHit): SearchHit {
  return {
    ref: { kind: 'person', id: user.username },
    title: user.display_name || user.username,
    subtitle: `@${user.username}`,
    icon: 'user',
  };
}

/** People I already chat with: an accepted direct chat, and not in `skip`. */
export function contactsProvider(skip: () => ReadonlySet<string>): SearchProvider {
  return {
    id: 'chat.contacts',
    section: 'chat',
    label: 'chat.dialog.contacts',
    search: (_query, text, { limit }) => {
      const needle = text.trim().toLocaleLowerCase();
      const hidden = skip();
      const hits = conversations.value
        .filter((c) => c.kind === 'dm' && !c.request && c.peer_username && !hidden.has(c.peer_username))
        .filter((c) => !needle || `${c.peer_username} ${c.peer_display_name}`.toLocaleLowerCase().includes(needle))
        .slice(0, limit)
        .map((c) => personHit({ username: c.peer_username, display_name: c.peer_display_name }));
      return Promise.resolve(hits);
    },
  };
}

/** People on this server, for kit pickers (at least 2 characters, as the server asks). */
export function peopleProvider(skip: () => ReadonlySet<string>): SearchProvider {
  return {
    id: 'chat.people',
    section: 'chat',
    label: 'chat.dialog.people',
    search: async (_query, text, { limit, signal }) => {
      const typed = text.trim();
      if (typed.length < 2) return [];
      const { users } = await chatApi.searchUsers(typed, signal);
      const hidden = skip();
      return users.filter((user) => !hidden.has(user.username)).slice(0, limit).map(personHit);
    },
  };
}

/** A person in a picker's list: their photo, name and username. */
export function PersonHitView({ hit }: Readonly<{ hit: SearchHit }>): JSX.Element {
  return (
    <>
      <Avatar person={personOf(hit.ref.id, hit.title)} size={28} label="" />
      <span class="min-w-0 flex-1">
        <span class="block truncate">{hit.title}</span>
        {hit.subtitle ? <span class="block truncate text-xs text-fg-muted">{hit.subtitle}</span> : null}
      </span>
    </>
  );
}

export interface CheckRowProps {
  readonly checked: boolean;
  readonly onToggle: (checked: boolean) => void;
  readonly person: PersonRef;
  readonly title: string;
  readonly subtitle?: string;
  readonly presence?: Presence;
  readonly disabled?: boolean;
  /** After the text: how sending went, a badge. */
  readonly trailing?: ComponentChildren;
}

/** A whole-row tick box with a photo, for lists of people or chats. */
export function CheckRow({ checked, onToggle, person, title, subtitle, presence: state, disabled = false, trailing }: Readonly<CheckRowProps>): JSX.Element {
  return (
    <li>
      <label class={cx('chat-row', checked && 'chat-row-on')} data-disabled={disabled ? '' : undefined}>
        <input
          type="checkbox"
          class="checkbox checkbox-primary checkbox-sm"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onToggle(event.currentTarget.checked)}
        />
        <Avatar person={person} size={32} label="" presence={state} />
        <span class="chat-row-text">
          <span class="chat-row-title">{title}</span>
          {subtitle ? <span class="chat-row-sub">{subtitle}</span> : null}
        </span>
        {trailing}
      </label>
    </li>
  );
}

/**
 * A button's work outside the button's own progress (after a confirm dialog,
 * say): `busy` while it runs; a failure becomes an error toast.
 */
export function useBusy(): { readonly busy: boolean; readonly run: (work: () => Promise<void>) => void } {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const run = (work: () => Promise<void>): void => {
    setBusy(true);
    work().then(
      () => {
        if (alive.current) setBusy(false);
      },
      (error: unknown) => {
        if (alive.current) setBusy(false);
        toast({ message: errorText(error), tone: 'error' });
      },
    );
  };
  return { busy, run };
}
