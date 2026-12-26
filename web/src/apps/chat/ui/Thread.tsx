// One open conversation: header (calls, Secure Chat, details), request and
// pin bars, the messages, who's typing, and the composer.
import { useSignal } from '@preact/signals';
import { useEffect, useMemo, useRef } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { useBreakpoint } from '@kit/layout';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { ErrorState, Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import { callsEnabled, setCallMinimized, startCall, type CallState } from '@lib/legacy/chat/calls';
import { confirmDialog } from '@kit/dialog';
import { chatApi } from '../data/api';
import { beforeSend, type RefAnswers } from '../data/access';
import { editText, sendFiles, sendGif, sendText, sendTyping } from '../data/send';
import { bodyText } from '../data/format';
import {
  conversation,
  conversationName,
  me,
  memberName,
  openThread,
  patchConversation,
  presence,
  thread,
  typingNames,
  type Thread as ThreadData,
} from '../data/store';
import type { Conversation, Pin } from '../data/types';
import { Composer, type ComposerTarget, type Draft } from './Composer';
import { stageFiles, type ReplyTarget } from './composer-state';
import { useFileDrop } from './composer/drop';
import { CollabShelf, pinPickerFor } from './composer/Shelf';
import { HeaderFace, HeaderRing } from './blinks';
import { personOf } from './ConversationList';
import { openConversationSettings, openGroupCall, openKeyBackup } from './dialogs/host';
import { forgetSelectedMessages, loadMessageActions } from './message-actions';
import { MessageList, selectMode } from './MessageList';
import { quoteRuns } from './rich-text';
import { answerRequest, forgetConversation } from './requests';
import { startSecure } from './secure-state';
import { ChatBadge, ChatLocked } from '../e2ee/parts';

function subtitle(c: Conversation, typing: readonly string[]): string {
  if (typing.length === 1) return t('chat.thread.typingOne', { name: memberName(c, typing[0] ?? '') });
  if (typing.length === 2) return t('chat.thread.typingTwo', { a: memberName(c, typing[0] ?? ''), b: memberName(c, typing[1] ?? '') });
  if (typing.length > 2) return t('chat.thread.typingMany');
  if (c.kind === 'group') {
    const online = c.members.filter((m) => m.username !== me.value && presence.value.get(m.username)).length;
    return online ? t('chat.thread.membersOnline', { count: c.members.length, online }) : t('chat.thread.members', { count: c.members.length });
  }
  return presence.value.get(c.peer_username) ? t('chat.thread.online') : t('chat.thread.offline');
}

function RequestBanner({ c }: Readonly<{ c: Conversation }>) {
  if (c.request === 'incoming') {
    return (
      <div class="chat-banner" role="region" aria-label={t('chat.thread.requestLabel')}>
        <p>{t('chat.thread.requestIncoming', { name: conversationName(c) })}</p>
        <div class="chat-banner-actions">
          <Button variant="ghost" size="sm" onClick={() => answerRequest(c, 'decline')}>
            {t('chat.thread.decline')}
          </Button>
          <Button variant="primary" size="sm" onClick={() => answerRequest(c, 'accept')}>
            {t('chat.thread.accept')}
          </Button>
        </div>
      </div>
    );
  }
  if (c.request === 'outgoing') {
    return (
      <div class="chat-banner" role="status">
        <p>{t('chat.thread.requestOutgoing', { name: conversationName(c) })}</p>
      </div>
    );
  }
  return null;
}

function PinnedBar({ t: data, onJump }: Readonly<{ t: ThreadData; onJump: (id: string) => void }>) {
  const pins = data.pins.value;
  const latest: Pin | undefined = pins[pins.length - 1];
  if (!latest) return null;
  const entries: MenuEntry[] = pins
    .slice()
    .reverse()
    .map((pin) => ({ id: pin.message_id, label: bodyText(pin.preview ?? '') || t('chat.thread.pinnedMessage'), icon: 'pin', run: () => onJump(pin.message_id) }));
  return (
    <div class="chat-pinbar">
      <button type="button" class="chat-pinbar-main" onClick={() => onJump(latest.message_id)}>
        <span class="chat-pinbar-label">{t('chat.thread.pinned', { count: pins.length })}</span>
        <span class="chat-pinbar-text">{bodyText(latest.preview ?? '') ? quoteRuns(bodyText(latest.preview ?? '')) : t('chat.thread.pinnedMessage')}</span>
      </button>
      {pins.length > 1 ? <MenuButton entries={entries} label={t('chat.thread.allPins')} icon="chevron-down" variant="ghost" size="sm" /> : null}
    </div>
  );
}

function headerMenu(c: Conversation): MenuEntry[] {
  const entries: MenuEntry[] = [
    { id: 'details', label: c.kind === 'group' ? t('chat.thread.groupDetails') : t('chat.thread.details'), icon: 'settings', run: () => openConversationSettings(c.id) },
    {
      id: 'mute',
      label: c.muted ? t('chat.list.unmute') : t('chat.list.mute'),
      icon: c.muted ? 'bell' : 'bell-off',
      run: async () => {
        const data = await chatApi.mute(c.id, !c.muted);
        patchConversation(c.id, { muted: data.muted });
        toast({ message: data.muted ? t('chat.thread.mutedToast') : t('chat.thread.unmutedToast'), tone: 'success' });
      },
    },
    ...(c.request ? [] : [{ id: 'pin-item', label: t('chat.shelf.pinMenu'), icon: 'pin' as const, run: () => (pinPickerFor.value = c.id) }]),
    { id: 'select', label: t('chat.thread.select'), icon: 'list-checks', run: () => (selectMode.value = { convId: c.id, ids: new Set() }) },
    { id: 'keys', label: t('chat.list.keyBackup'), icon: 'lock', run: () => openKeyBackup() },
    { kind: 'separator' },
  ];
  const group = c.kind === 'group';
  if (group) {
    entries.push({
      id: 'leave',
      label: t('chat.thread.leave'),
      icon: 'log-out',
      danger: true,
      run: async () => {
        const ok = await confirmDialog({ title: t('chat.dialog.leaveTitle'), body: t('chat.dialog.leaveBody'), confirmLabel: t('chat.dialog.leave'), danger: true });
        if (!ok) return;
        await chatApi.leave(c.id);
        forgetConversation(c.id);
      },
    });
  }
  entries.push({
    id: 'delete',
    label: t('chat.thread.deleteChat'),
    icon: 'trash',
    danger: true,
    run: async () => {
      const ok = await confirmDialog({
        title: group ? t('chat.dialog.deleteGroupTitle') : t('chat.dialog.deleteDmTitle'),
        body: group ? t('chat.dialog.deleteGroupBody') : t('chat.dialog.deleteDmBody'),
        confirmLabel: t('chat.dialog.delete'),
        danger: true,
      });
      if (!ok) return;
      await chatApi.deleteConversation(c.id);
      forgetConversation(c.id);
      toast({ message: t('chat.thread.deletedToast'), tone: 'success' });
    },
  });
  return entries;
}

function CallButtons({ c, call }: Readonly<{ c: Conversation; call: CallState }>) {
  if (!callsEnabled() || c.request) return null;
  const here = call.conversationId === c.id && call.phase !== 'idle' && call.phase !== 'incoming';
  if (here) {
    return (
      <Button variant="soft" size="sm" icon="phone" onClick={() => setCallMinimized(false)}>
        {t('chat.call.return')}
      </Button>
    );
  }
  const busy = call.phase !== 'idle' && call.phase !== 'incoming';
  // Both are drawn; the pane's width shows one of them (.chat-calls in thread.css).
  const entries: MenuEntry[] = [
    { id: 'voice', label: t('chat.call.voice'), icon: 'phone', disabled: busy, run: () => startCall(c.id, 'audio') },
    { id: 'video', label: t('chat.call.video'), icon: 'video', disabled: busy, run: () => startCall(c.id, 'video') },
    ...(c.kind === 'group' ? [{ id: 'group', label: t('chat.call.group'), icon: 'users', disabled: busy, run: () => openGroupCall(c.id) } satisfies MenuEntry] : []),
  ];
  return (
    <>
      <span class="chat-calls-menu">
        <MenuButton entries={entries} label={t('chat.call.choose')} icon="phone" variant="ghost" size="sm" />
      </span>
      <span class="chat-calls">
        <IconButton icon="phone" label={t('chat.call.voice')} variant="ghost" size="sm" disabled={busy} onClick={() => startCall(c.id, 'audio')} />
        <IconButton icon="video" label={t('chat.call.video')} variant="ghost" size="sm" disabled={busy} onClick={() => startCall(c.id, 'video')} />
        {c.kind === 'group' ? (
          <IconButton icon="users" label={t('chat.call.group')} variant="ghost" size="sm" disabled={busy} onClick={() => openGroupCall(c.id)} />
        ) : null}
      </span>
    </>
  );
}

interface HeaderProps {
  readonly c: Conversation;
  readonly data: ThreadData;
  readonly call: CallState;
  readonly onBack?: () => void;
  readonly onFull?: () => void;
}

function ThreadHeader({ c, data, call, onBack, onFull }: HeaderProps) {
  const narrow = useBreakpoint() !== 'desktop';
  const typing = typingNames(data);
  const online = c.kind === 'dm' ? presence.value.get(c.peer_username) : undefined;
  // A direct chat's person may have blinks: their ring opens them.
  const peer = c.kind === 'dm' && !c.request ? c.peer_username : '';
  return (
    <header class="chat-thread-head">
      {narrow || onBack ? <IconButton icon="arrow-left" label={t('chat.thread.back')} variant="ghost" size="sm" onClick={onBack ?? (() => navigate('/chat'))} /> : null}
      <HeaderRing username={peer} person={personOf(c)} {...(online === undefined ? {} : { presence: online ? 'online' : 'offline' })} />
      <button type="button" class="chat-thread-who" onClick={() => void openConversationSettings(c.id)} aria-label={t('chat.thread.detailsOf', { name: conversationName(c) })}>
        <HeaderFace username={peer} person={personOf(c)} size={36} {...(online === undefined ? {} : { presence: online ? 'online' : 'offline' })} />
        <span class="chat-thread-names">
          <span class="chat-thread-title">{conversationName(c)}</span>
          <span class="chat-thread-sub" aria-live="polite">
            {subtitle(c, typing)}
          </span>
        </span>
      </button>
      <ChatBadge c={c} compact />
      <div class="chat-thread-tools">
        <CallButtons c={c} call={call} />
        {c.kind === 'dm' && !c.request ? (
          <IconButton icon="lock" label={t('chat.secure.start')} variant="ghost" size="sm" onClick={() => startSecure(c.peer_username)} />
        ) : null}
        {onFull ? <IconButton icon="maximize" label={t('chat.dock.openFull')} variant="ghost" size="sm" onClick={onFull} /> : null}
        <MenuButton entries={headerMenu(c)} label={t('chat.thread.more')} icon="more-vertical" variant="ghost" size="sm" />
      </div>
    </header>
  );
}

export function chatTarget(c: Conversation): ComposerTarget {
  const id = c.id;
  return {
    key: id,
    label: t('chat.composer.placeholder', { name: conversationName(c) }),
    convId: id,
    group: c.kind === 'group' ? c : null,
    restoreText: false,
    send: async (draft: Draft, signal: AbortSignal) => {
      const replyTo = draft.reply?.id ?? null;
      // Its lists, polls and meetings are linked to the chat (as before, not those answered "No"); what was answered "Yes" to is shared.
      if (draft.body) void beforeSend(id, draft.body, draft.answers);
      if (draft.files.length || draft.paths.length) {
        await sendFiles(id, { files: draft.files, sourcePaths: draft.paths.map((p) => p.path), caption: draft.body, replyTo, voice: draft.voice, signal });
      } else {
        await sendText(id, { body: draft.body, replyTo });
      }
    },
    sendGif: (item, reply: ReplyTarget | null) => sendGif(id, item, reply?.id ?? null),
    edit: async (messageId: string, body: string, answers?: RefAnswers) => {
      void beforeSend(id, body, answers);
      await editText(id, messageId, body);
    },
    typing: () => sendTyping(id),
  };
}

export interface ThreadProps {
  readonly id: string;
  readonly jumpTo: string;
  readonly call: CallState;
  /** In the dock: back to the list, and out to the full chat. */
  readonly onBack?: () => void;
  readonly onFull?: () => void;
}

export function Thread({ id, jumpTo, call, onBack, onFull }: ThreadProps) {
  const data = useMemo(() => thread(id), [id]);
  const jump = useSignal(jumpTo);
  const section = useRef<HTMLElement>(null);
  const dragging = useFileDrop(section, (files) => stageFiles(id, files));
  const c0 = conversation(id);
  // The name as shown, not only the stored title: a sealed group name opens after the first render.
  const shownName = conversationName(c0);
  const target = useMemo(() => (c0 ? chatTarget(c0) : null), [id, c0?.kind, c0?.members, c0?.title, c0?.peer_display_name, shownName]);
  useEffect(() => {
    void openThread(id);
    // "Add to list" and the like in the message menu (each when its section is usable).
    loadMessageActions();
    return () => forgetSelectedMessages(id);
  }, [id]);
  useEffect(() => {
    jump.value = jumpTo;
  }, [jumpTo]);
  const c = conversation(id);
  if (!c) {
    // The same <section> as below, so the drop zone stays attached once it loads.
    return (
      <section ref={section} class="chat-thread chat-thread-empty">
        <Spinner label={t('chat.thread.loading')} />
      </section>
    );
  }
  let body;
  if (data.status.value === 'error' && !data.messages.value.length) {
    body = <ErrorState title={t('chat.thread.loadFailed')} body={data.error.value} onRetry={() => void openThread(id)} />;
  } else if (data.status.value !== 'ready' && !data.messages.value.length) {
    body = (
      <div class="chat-thread-loading">
        <Spinner label={t('chat.thread.loading')} />
      </div>
    );
  } else {
    body = <MessageList c={c} data={data} jump={jump} />;
  }
  return (
    <section ref={section} class="chat-thread" aria-label={conversationName(c)}>
      <ThreadHeader c={c} data={data} call={call} {...(onBack ? { onBack } : {})} {...(onFull ? { onFull } : {})} />
      <RequestBanner c={c} />
      <ChatLocked c={c} />
      <PinnedBar t={data} onJump={(messageId) => (jump.value = messageId)} />
      {body}
      {dragging.value && !c.request ? (
        <div class="chat-drop" aria-hidden="true">
          {t('chat.composer.dropHere')}
        </div>
      ) : null}
      {c.request ? null : <CollabShelf convId={id} />}
      {c.request || !target ? null : <Composer target={target} />}
    </section>
  );
}
