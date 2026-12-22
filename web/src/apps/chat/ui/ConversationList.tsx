// The conversation list: chat requests and Secure Chat rooms first, then every
// conversation by latest activity. Search filters by name and can search the
// messages of every chat.
import { useComputed, useSignal } from '@preact/signals';
import { useEffect, useMemo } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { createSelection, VirtualList } from '@kit/list';
import { Menu, type MenuEntry } from '@kit/menu';
import { pointAnchor } from '@kit/popover';
import { chipView, kindName, refRuns, useOpenedRef } from '@kit/ref';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { beginDrag, endDrag, navigate, t } from '@shell';
import type { RefMatch } from '@lib/refs/parse';
import { refDefNow, refOffNow } from '@lib/refs/registry';
import type { CallState } from '@lib/legacy/chat/calls';
import type { SecureRoom } from '@lib/legacy/chat/secret';
import { chatApi } from '../data/api';
import { previews } from '../data/decrypt';
import { bodyText } from '../data/format';
import {
  conversationName,
  conversations,
  listError,
  listStatus,
  loadList,
  me,
  patchConversation,
  presence,
} from '../data/store';
import type { Conversation } from '../data/types';
import { oldChatKeyReplaced, photoUrl } from '../e2ee/state';
import { openChatSearch, openConversationSettings, openKeyBackup, openNewChat, openNewGroup } from './dialogs/host';
import { BlinkAddButton, BlinkLine, RowAvatar } from './blinks';
import { answerRequest } from './requests';
import { listTime } from './time';
import { secureAccept, secureDecline, secureRooms, startSecure } from './secure-state';

export type Row =
  | { readonly kind: 'conv'; readonly key: string; readonly c: Conversation }
  | { readonly kind: 'secure'; readonly key: string; readonly room: SecureRoom };

export function personOf(c: Conversation): { username: string; name: string; avatarUrl?: string } {
  // A sealed photo (end-to-end group) shows once opened here.
  const photo = c.avatar_url ? photoUrl(c.avatar_url) : '';
  if (c.kind === 'group') return { username: '', name: conversationName(c), ...(photo ? { avatarUrl: photo } : {}) };
  return { username: c.peer_username, name: c.peer_display_name || c.peer_username, avatarUrl: `/api/avatar/${encodeURIComponent(c.peer_username)}` };
}

export function previewOf(c: Conversation): string {
  if (c.request === 'incoming') return t('chat.list.requestIncoming');
  if (c.request === 'outgoing') return t('chat.list.requestOutgoing');
  const decrypted = previews.value.get(c.id);
  if (decrypted && decrypted.stamp.startsWith(c.updated_at)) return bodyText(decrypted.text) || t('chat.list.attachment');
  if (c.last_type === 'gif') return t('chat.list.gif');
  if (c.last_e2e) return t('chat.list.encrypted');
  return bodyText(c.last_preview) || t(c.last_type && c.last_type !== 'text' ? 'chat.list.attachment' : 'chat.list.noMessages');
}

/** A reference in a preview: the item's title as the thread's chip shows it (opened when sealed), as plain words. */
function RefTitle({ token }: Readonly<{ token: RefMatch }>) {
  const entry = useOpenedRef(token);
  const def = refDefNow(token, entry.value);
  const view = chipView(token, entry, def, refOffNow(token, entry.value));
  // Not its random name while it loads: "list" until the title is known.
  return <>{view.state === 'loading' ? kindName(token.kind, def) : view.text}</>;
}

/** The preview line, references shown by their titles. */
export function PreviewText({ text }: Readonly<{ text: string }>) {
  return <>{refRuns(text, { keyBase: 'p', chip: (token) => <RefTitle token={token} /> })}</>;
}

function rowOrder(c: Conversation): number {
  if (c.request === 'incoming') return 0;
  return 1;
}

function matches(text: string, needle: string): boolean {
  return text.toLowerCase().includes(needle);
}

function ConversationRow({ c, active, call }: Readonly<{ c: Conversation; active: boolean; call: CallState | null }>) {
  const person = personOf(c);
  const online = c.kind === 'dm' ? presence.value.get(c.peer_username) : undefined;
  const inCall = call !== null && call.conversationId === c.id && call.phase !== 'idle';
  return (
    <div
      class={`chat-row ${active ? 'chat-row-open' : ''} ${c.unread > 0 ? 'chat-row-unread' : ''}`}
      draggable
      onDragStart={(event) => beginDrag({ kind: 'chat', id: c.id, title: conversationName(c), quote: previewOf(c) }, event)}
      onDragEnd={() => endDrag()}
    >
      <RowAvatar username={c.kind === 'dm' ? c.peer_username : ''} person={person} size={40} {...(online === undefined ? {} : { presence: online ? 'online' : 'offline' })} />
      <div class="chat-row-main">
        <div class="chat-row-top">
          <span class="chat-row-name">{conversationName(c)}</span>
          {c.muted ? <Icon name="bell-off" size={14} label={t('chat.list.muted')} /> : null}
          <span class="chat-row-time">{listTime(c.updated_at)}</span>
        </div>
        <div class="chat-row-bottom">
          <span class="chat-row-preview">
            <PreviewText text={previewOf(c)} />
          </span>
          {inCall ? <Chip color="green" size="sm" icon="phone" label={t('chat.list.inCall')} /> : null}
          {c.request === 'incoming' ? <Chip color="blue" size="sm" label={t('chat.list.request')} /> : null}
          {c.unread > 0 ? (
            <span class="badge badge-primary badge-sm" aria-label={t('chat.list.unread', { count: c.unread })}>
              {c.unread > 99 ? '99+' : c.unread}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SecureRow({ room, active }: Readonly<{ room: SecureRoom; active: boolean }>) {
  let preview = t('chat.secure.waitingAccept');
  if (room.requested) preview = t('chat.secure.requestPreview');
  else if (room.open) preview = t('chat.secure.title');
  return (
    <div class={`chat-row chat-row-secure ${active ? 'chat-row-open' : ''}`}>
      <span class="chat-secure-avatar" aria-hidden="true">
        <Icon name="lock" size={18} />
      </span>
      <div class="chat-row-main">
        <div class="chat-row-top">
          <span class="chat-row-name">{room.peer}</span>
          <Chip color="amber" size="sm" icon="clock" label={t('chat.secure.short')} />
        </div>
        <div class="chat-row-bottom">
          <span class="chat-row-preview">{preview}</span>
          {room.unread > 0 ? <span class="badge badge-primary badge-sm">{room.unread}</span> : null}
        </div>
      </div>
    </div>
  );
}

function conversationMenu(c: Conversation): MenuEntry[] {
  const entries: MenuEntry[] = [{ id: 'open', label: t('chat.list.open'), icon: 'message', run: () => navigate(`/chat?c=${encodeURIComponent(c.id)}`) }];
  if (c.request === 'incoming') {
    entries.push(
      { id: 'accept', label: t('chat.thread.accept'), icon: 'check', run: () => answerRequest(c, 'accept') },
      { id: 'decline', label: t('chat.thread.decline'), icon: 'x', danger: true, run: () => answerRequest(c, 'decline') },
    );
  }
  entries.push({
    id: 'mute',
    label: c.muted ? t('chat.list.unmute') : t('chat.list.mute'),
    icon: c.muted ? 'bell' : 'bell-off',
    run: async () => {
      const data = await chatApi.mute(c.id, !c.muted);
      patchConversation(c.id, { muted: data.muted });
    },
  });
  if (c.kind === 'dm' && !c.request) {
    entries.push({ id: 'secure', label: t('chat.secure.start'), icon: 'lock', run: () => startSecure(c.peer_username) });
  }
  entries.push({ kind: 'separator' }, { id: 'settings', label: t('chat.list.details'), icon: 'settings', run: () => openConversationSettings(c.id) });
  return entries;
}

function secureMenu(room: SecureRoom): MenuEntry[] {
  const open = { id: 'open', label: t('chat.list.open'), icon: 'lock', run: () => navigate(`/chat?secure=${encodeURIComponent(room.roomId)}`) };
  if (!room.requested) return [open];
  return [
    open,
    { id: 'accept', label: t('chat.thread.accept'), icon: 'check', run: () => secureAccept(room.roomId) },
    { id: 'decline', label: t('chat.thread.decline'), icon: 'x', danger: true, run: () => secureDecline(room.roomId) },
  ];
}

function anchorOf(at: { x: number; y: number } | HTMLElement) {
  return at instanceof HTMLElement ? at : pointAnchor(at.x, at.y);
}

export interface ConversationListProps {
  readonly activeId: string;
  readonly secureId: string;
  readonly call: CallState | null;
  /** Open a conversation somewhere other than /chat (the dock). */
  readonly onOpenConversation?: (convId: string) => void;
}

export function ConversationList({ activeId, secureId, call, onOpenConversation }: ConversationListProps) {
  const query = useSignal('');
  const menu = useSignal<{ entries: MenuEntry[]; at: { x: number; y: number } | HTMLElement } | null>(null);
  const selection = useMemo(() => createSelection('single'), []);
  const rows = useComputed<Row[]>(() => {
    const needle = query.value.trim().toLowerCase();
    const secure: Row[] = secureRooms.value
      .filter((room) => !needle || matches(room.peer, needle))
      .map((room) => ({ kind: 'secure', key: `s:${room.roomId}`, room }));
    const convs: Row[] = [...conversations.value]
      .filter((c) => !needle || matches(conversationName(c, me.value), needle) || c.members.some((m) => matches(m.username, needle)))
      .sort((a, b) => rowOrder(a) - rowOrder(b))
      .map((c) => ({ kind: 'conv', key: `c:${c.id}`, c }));
    return [...secure, ...convs];
  });
  // Highlight the open conversation (a plain effect: the selection's own
  // signals are written here, never read as dependencies).
  useEffect(() => {
    let key: string | null = null;
    if (secureId) key = `s:${secureId}`;
    else if (activeId) key = `c:${activeId}`;
    selection.setActive(key);
    if (key) selection.only(key);
    else selection.clear();
  }, [selection, secureId, activeId]);
  const show = (convId: string): void => {
    if (onOpenConversation) onOpenConversation(convId);
    else navigate(`/chat?c=${encodeURIComponent(convId)}`);
  };
  const open = (row: Row): void => {
    if (row.kind === 'secure') navigate(`/chat?secure=${encodeURIComponent(row.room.roomId)}`);
    else show(row.c.id);
  };
  const startChat = async (): Promise<void> => {
    const id = await openNewChat();
    if (id) show(id);
  };
  const startGroup = async (): Promise<void> => {
    const id = await openNewGroup();
    if (id) show(id);
  };
  const searchAll = async (): Promise<void> => {
    const hit = await openChatSearch();
    if (hit) navigate(`/chat?c=${encodeURIComponent(hit.conversationId)}&m=${encodeURIComponent(hit.messageId)}`);
  };
  let body;
  if (listStatus.value === 'error' && !conversations.value.length) {
    body = <ErrorState title={t('chat.list.loadFailed')} body={listError.value} onRetry={() => void loadList()} />;
  } else if (listStatus.value !== 'ready' && !conversations.value.length) {
    body = (
      <div class="p-3" aria-busy="true">
        <Skeleton avatar lines={2} />
        <Skeleton avatar lines={2} />
        <Skeleton avatar lines={2} />
      </div>
    );
  } else {
    body = (
      <VirtualList<Row>
        items={rows.value}
        getKey={(row) => row.key}
        estimateSize={68}
        label={t('chat.list.label')}
        selection={selection}
        openOnClick
        onOpen={open}
        onContextMenu={(row, at) => {
          menu.value = { entries: row.kind === 'secure' ? secureMenu(row.room) : conversationMenu(row.c), at };
        }}
        render={(row) =>
          row.kind === 'secure' ? (
            <SecureRow room={row.room} active={row.room.roomId === secureId} />
          ) : (
            <ConversationRow c={row.c} active={row.c.id === activeId} call={call} />
          )
        }
        empty={
          query.value ? (
            <EmptyState icon="search" title={t('chat.list.noMatches')} />
          ) : (
            <EmptyState icon="message" title={t('chat.list.empty')} body={t('chat.list.emptyBody')} />
          )
        }
        class="chat-list-rows"
      />
    );
  }
  const anchor = menu.value ? anchorOf(menu.value.at) : null;
  return (
    <div class="chat-list">
      <header class="chat-list-head">
        <h1 class="chat-list-title">{t('chat.title')}</h1>
        <div class="chat-list-tools">
          <IconButton icon="search" label={t('chat.list.searchAll')} variant="ghost" size="sm" onClick={searchAll} />
          {oldChatKeyReplaced() ? null : <IconButton icon="lock" label={t('chat.list.keyBackup')} variant="ghost" size="sm" onClick={() => openKeyBackup()} />}
          <IconButton icon="users" label={t('chat.list.newGroup')} variant="ghost" size="sm" onClick={startGroup} />
          <BlinkAddButton />
          <IconButton icon="compose" label={t('chat.list.newChat')} variant="primary" size="sm" onClick={startChat} />
        </div>
      </header>
      <BlinkLine />
      <div class="chat-list-search">
        <SearchField label={t('chat.list.filter')} hideLabel value={query.value} onValue={(value) => (query.value = value)} placeholder={t('chat.list.filter')} />
      </div>
      {body}
      <Menu anchor={anchor} open={menu.value !== null} onClose={() => (menu.value = null)} entries={menu.value?.entries ?? []} label={t('chat.list.actions')} />
    </div>
  );
}
