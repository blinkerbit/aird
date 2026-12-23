// One message: who and when, a reply's quote, the body (decrypted here),
// attachments, GIFs and cards, reactions, my receipt, and its actions (hover
// toolbar, right-click or long-press menu, keyboard menu button).
// With the Planner (flag 'planner'): a list card shows a progress ring, a
// list line's card ticks the task in place (for people who may change it; it
// follows the line's state from the chat's refs), a poll card votes in a dialog
// (Polls' hidden polls.vote), and the menu has "Add as task" (planner.add-task).
import { useSignal } from '@preact/signals';
import type { JSX } from 'preact';
import type { IconName } from '@contracts/ui';
import type { EntityRef } from '@contracts/wire.generated';
import { useEffect, useRef, useState } from 'preact/hooks';
import { actionContext, ensureAction } from '@actions';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { useLongPress } from '@kit/gestures';
import { Icon } from '@kit/icons';
import { Menu, MenuButton, type MenuEntry } from '@kit/menu';
import { pointAnchor, Popover } from '@kit/popover';
import { LOCKED, OPENING, openedText } from '@kit/ref';
import { toast } from '@kit/toast';
import { changeTask, rememberZone } from '@shell/parts/planner';
import { nextDueText, rolledOn } from '@lib/planner/next';
import { beginDrag, endDrag, navigate, t, useMe } from '@shell';
import { attachmentName, chatApi, fileUrl } from '../data/api';
import { collabHref, mentionTokens, resolveToken } from '../data/collab';
import { textOf } from '../data/decrypt';
import { bodyText, toEditable } from '../data/format';
import { ensureRefs, findLine, findRef, loadRefs } from '../data/refs';
import { retryLocal } from '../data/send';
import { reportDeleted } from '../data/uses';
import { conversationName, dropLocal, dropMessage, me, memberName, type LocalSend, type Thread } from '../data/store';
import type { Attachment, ChatLineState, Conversation, Message } from '../data/types';
import { AccessLine, accessOf } from './access';
import { e2eeFlag, isE2EChat, isSealedValue, isV2Message, reactionText } from '../e2ee/state';
import { cardTitle, confirmPlainCopy, downloadSealed, SealedFiles, sealedFiles, sealedCardTitle, SealedLaterNote, UnverifiedNote } from '../e2ee/parts';
import { composerFor, stopUpload } from './composer-state';
import { replyQuote, slideTransform, SwipeReplyHint, useMessageSwipe, withLongPress } from './swipe-reply';
import { openForward, openImageViewer } from './dialogs/host';
import { LoopGif } from './LoopGif';
import { selectMode } from './MessageList';
import { EmojiPicker, FileBrowserDialog } from './pickers';
import { messageActionEntries, messageRef, selectMessages } from './message-actions';
import { quoteRuns, richText } from './rich-text';
import { fullTime, messageTime } from './time';

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '🎉'] as const;

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic)$/i;
const VIDEO_EXT = /\.(?:mp4|webm|mov|m4v)$/i;

function kindOf(att: Attachment): string {
  const kind = att.media_kind ?? '';
  if (kind) return kind;
  const name = attachmentName(att);
  if (IMAGE_EXT.test(name)) return 'image';
  if (VIDEO_EXT.test(name)) return 'video';
  return 'file';
}

function sizeLabel(bytes: number | undefined): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 && unit ? value.toFixed(1) : Math.round(value)} ${units[unit] ?? ''}`;
}

function senderName(c: Conversation, m: Message): string {
  return m.sender_display_name || memberName(c, m.sender_username);
}

/** Save one or several attachments into a folder of your Aird, one at a time, and say how it went. */
async function saveToAird(c: Conversation, m: Message, indexes: readonly number[], folder: string): Promise<void> {
  if (indexes.length === 1) {
    const data = await chatApi.saveCopy(c.id, m.id, indexes[0] ?? 0, folder);
    toast({ message: data.already_owner ? t('chat.msg.alreadyYours') : t('chat.msg.savedTo', { path: data.saved_rel }), tone: 'success' });
    return;
  }
  let saved = 0;
  let already = 0;
  let firstError = '';
  for (const index of indexes) {
    try {
      // One after another: copies landing in the same folder must not race for a name.
      const data = await chatApi.saveCopy(c.id, m.id, index, folder);
      if (data.already_owner) already += 1;
      else saved += 1;
    } catch (error) {
      firstError ||= error instanceof Error ? error.message : t('chat.msg.failed');
    }
  }
  const summary = already ? t('chat.msg.savedManyAlready', { count: saved, already }) : t('chat.msg.savedMany', { count: saved });
  toast({ message: firstError ? `${summary} ${firstError}` : summary, tone: firstError ? 'warning' : 'success' });
}

function AttachmentView({ c, m, att, index, images, onSave }: Readonly<{ c: Conversation; m: Message; att: Attachment; index: number; images: readonly { url: string; name: string }[]; onSave: (index: number) => void }>) {
  const kind = kindOf(att);
  const name = attachmentName(att);
  const url = fileUrl(c.id, m.id, index);
  if (kind === 'image' || kind === 'gif') {
    const at = images.findIndex((img) => img.url === url);
    if (kind === 'gif' || /\.gif$/i.test(name)) {
      return (
        <span class="chat-att-image chat-att-gif">
          <LoopGif src={url} alt={name} onOpen={() => openImageViewer(images, Math.max(0, at))} />
        </span>
      );
    }
    return (
      <button type="button" class="chat-att-image" onClick={() => openImageViewer(images, Math.max(0, at))} aria-label={t('chat.msg.viewImage', { name })}>
        <img src={url} alt={name} loading="lazy" decoding="async" />
      </button>
    );
  }
  if (kind === 'voice') {
    return (
      <div class="chat-att-voice">
        <Icon name="mic" size={16} />
        <audio controls preload="none" src={url} aria-label={t('chat.msg.voiceMessage')} />
      </div>
    );
  }
  if (kind === 'video') {
    return <video class="chat-att-video" controls preload="metadata" src={url} aria-label={name} />;
  }
  const mineFile = (att.owner_username || m.sender_username) === me.value;
  const folder = kind === 'folder';
  return (
    <div class="chat-att-file">
      <Icon name={folder ? 'folder' : 'file'} size={20} />
      <span class="chat-att-file-text">
        <span class="chat-att-name" title={name}>
          {folder ? `${name}/` : name}
        </span>
        <span class="chat-att-size">{sizeLabel(att.size_bytes)}</span>
      </span>
      {folder ? (
        <a class="btn btn-ghost btn-xs" href={att.share_url || url} target="_blank" rel="noopener noreferrer">
          {t('chat.msg.open')}
        </a>
      ) : (
        <a class="btn btn-ghost btn-xs" href={fileUrl(c.id, m.id, index, true)} download={name}>
          <Icon name="download" size={14} />
          <span class="sr-only">{t('chat.msg.downloadNamed', { name })}</span>
        </a>
      )}
      {mineFile ? null : <IconButton icon="upload" label={t('chat.msg.saveToAird')} size="xs" variant="ghost" onClick={() => onSave(index)} />}
    </div>
  );
}

function GifView({ m }: Readonly<{ m: Message }>) {
  const gif = m.metadata?.klipy;
  if (!gif?.url) return null;
  return <LoopGif src={gif.url} alt={gif.title || 'GIF'} {...(gif.width ? { width: gif.width } : {})} {...(gif.height ? { height: gif.height } : {})} />;
}

/** How far a list is done, as a ring (the Planner's list cards). */
function ProgressRing({ done, total }: Readonly<{ done: number; total: number }>) {
  const share = total > 0 ? Math.min(1, done / total) : 0;
  const around = 2 * Math.PI * 8;
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" class="shrink-0 -rotate-90" aria-hidden="true" data-share={Math.round(share * 100)}>
      <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="2.5" class="opacity-20" />
      <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" class="text-primary" stroke-dasharray={`${share * around} ${around}`} />
    </svg>
  );
}

/** Runs another section's hidden action on `selection`; false when it isn't here. */
async function runHidden(id: string, selection: readonly EntityRef[]): Promise<boolean> {
  const action = await ensureAction(id);
  if (!action) return false;
  await action.run({ ...actionContext.peek(), selection });
  return true;
}

type Card = NonNullable<NonNullable<Message['metadata']>['card']>;

/**
 * A line card's words: from the sealed message (an end-to-end chat), else the card's own (a plain
 * chat and list), else, for people who may open an end-to-end list, its words opened here; else "A task".
 */
function lineTitle(m: Message, card: Card, state: ChatLineState | undefined): string {
  const sealed = sealedCardTitle(m);
  if (sealed) return sealed;
  const own = card.title ?? '';
  if (own && !isSealedValue(own)) return own;
  if (state?.text && state.listId) {
    const opened = openedText({ title: state.text, space: `list:${state.listId}`, field: `item:${card.id}:text` });
    if (opened && opened !== OPENING && opened !== LOCKED) return opened;
  }
  return t('chat.msg.aTask');
}

/** Under a line card's title: removed, view only, or nothing while it can be ticked (or isn't known yet). */
function lineNote(state: ChatLineState | undefined, canTick: boolean): string {
  if (state?.gone) return t('chat.msg.taskGone');
  if (!state || canTick) return '';
  return state.task === false ? t('chat.msg.taskNoLonger') : t('chat.msg.taskViewOnly');
}

/** A line card's done mark for people who can't tick it. */
function DoneMark({ done }: Readonly<{ done: boolean }>) {
  const label = done ? t('chat.msg.taskIsDone') : t('chat.msg.taskNotDone');
  return (
    <span class={`inline-flex size-6 shrink-0 items-center justify-center ${done ? 'text-primary' : 'text-fg-muted'}`} role="img" aria-label={label} title={label}>
      {done ? <Icon name="circle-check" size={20} /> : <span class="block size-4 rounded-full border-2 border-current" />}
    </span>
  );
}

/** A line card's tick (people who may change the line), else its done mark. */
function LineTick({ done, canTick, title, onTick }: Readonly<{ done: boolean; canTick: boolean; title: string; onTick: () => Promise<void> }>) {
  if (!canTick) return <DoneMark done={done} />;
  return (
    <Button size="xs" variant={done ? 'primary' : 'secondary'} icon={done ? 'circle-check' : 'check'} role="checkbox" aria-checked={done} aria-label={done ? t('chat.msg.taskMarkOpen', { title }) : t('chat.msg.taskMarkDone', { title })} onClick={onTick}>
      {done ? t('chat.msg.taskIsDone') : t('chat.msg.taskTick')}
    </Button>
  );
}

/**
 * This person's tick, over the line's state as it was loaded then (`over`). It shows until the
 * chat's refs load again (each load brings new states): then the line's state now is the truth,
 * so a change made elsewhere later (back to the state before the tick, too) shows.
 */
interface MyTick {
  readonly done: boolean;
  readonly over: ChatLineState | undefined;
}

function shownDone(mine: MyTick | null, state: ChatLineState | undefined, card: Card): boolean {
  if (mine !== null && mine.over === state) return mine.done;
  return state?.done ?? card.snapshot?.['done'] === true;
}

/**
 * A list line's card (the Planner). The card links nothing: its state now (done, who may tick
 * it) comes with the chat's refs, which reload as the list changes. People who may change the
 * line tick it in place (a refusal puts it back); everyone else sees whether it is done, with Open.
 */
/** The toast after a tick: done, open again, or done and on to its next date (a repeating task). */
function tickWords(ticked: boolean, item: Parameters<typeof rolledOn>[1]): string {
  if (rolledOn(ticked, item)) return t('chat.msg.taskNext', { when: nextDueText(item) });
  return item.done ? t('chat.msg.taskDone') : t('chat.msg.taskOpen');
}

function LineCard({ m, card }: Readonly<{ m: Message; card: Card }>) {
  const state = findLine(m.conversation_id, card.id);
  useEffect(() => ensureRefs(m.conversation_id), [m.conversation_id]);
  const [mine, setMine] = useState<MyTick | null>(null);
  const shown = shownDone(mine, state, card);
  const gone = state?.gone === true;
  const canTick = !gone && state?.canChange === true && state.task !== false;
  const title = lineTitle(m, card, state);
  const note = lineNote(state, canTick);
  const tick = async () => {
    const next = !shown;
    setMine({ done: next, over: state });
    try {
      // A repeating task rolls on the ticker's own calendar (their saved zone, else this device's).
      await rememberZone();
      const item = await changeTask(card.id, { done: next });
      setMine({ done: item.done, over: state });
      toast({ message: tickWords(next, item), tone: 'success' });
      void loadRefs(m.conversation_id).catch(() => undefined);
    } catch (error) {
      setMine(null);
      toast({ message: t('chat.msg.taskFailed'), tone: 'error' });
      throw error;
    }
  };
  return (
    <div class="chat-card" data-done={shown ? '' : undefined} data-gone={gone ? '' : undefined}>
      <LineTick done={shown} canTick={canTick} title={title} onTick={tick} />
      <span class="chat-card-text">
        <span class={`chat-card-title ${shown || gone ? 'line-through opacity-70' : ''}`}>{title}</span>
        {note ? <span class="chat-card-meta">{note}</span> : null}
      </span>
      {gone || state?.canOpen === false ? null : (
        <Button size="xs" variant="ghost" onClick={() => navigate(`/lists?note=${encodeURIComponent(card.id)}`)}>
          {t('chat.msg.openTask')}
        </Button>
      )}
    </div>
  );
}

/** A card's line under its title, its icon and where it opens. */
function cardLook(kind: string, id: string, snap: Readonly<Record<string, unknown>>): { readonly meta: string; readonly icon: IconName; readonly href: string } {
  if (kind === 'poll') return { meta: t('chat.msg.pollVotes', { count: Number(snap['total_votes'] ?? 0) }), icon: 'vote', href: collabHref('poll', id) };
  if (kind === 'list') return { meta: t('chat.msg.listDone', { done: Number(snap['done'] ?? 0), total: Number(snap['total'] ?? 0) }), icon: 'list-checks', href: collabHref('list', id) };
  return { meta: snap['live'] ? t('chat.msg.meetLive') : t('chat.msg.meetEnded'), icon: 'video', href: collabHref('meet', id, typeof snap['slug'] === 'string' ? snap['slug'] : '') };
}

function CardView({ m }: Readonly<{ m: Message }>) {
  const planner = useMe()?.flags['planner'] === true;
  const card = m.metadata?.card;
  if (!card || m.msg_type !== 'card') return null;
  const kind = card.kind.toLowerCase();
  if (kind === 'line') return planner ? <LineCard m={m} card={card} /> : null;
  // The counts now, from the chat's refs (reloaded on every collab_update), over the ones from when it was posted.
  const live = kind === 'list' || kind === 'poll' ? findRef(m.conversation_id, kind, card.id)?.counts : undefined;
  const snap: Readonly<Record<string, unknown>> = { ...(card.snapshot ?? {}), ...(live ?? {}) };
  const { meta, icon, href } = cardLook(kind, card.id, snap);
  // Who can open it, from the conversation's refs (loaded by the shelf); none when it isn't linked there.
  const access = kind === 'list' || kind === 'poll' ? accessOf(findRef(m.conversation_id, kind, card.id)) : null;
  const title = cardTitle(m, card);
  const vote = async () => {
    // Polls opens the ballot in a dialog; without it, the poll's page.
    if (!(await runHidden('polls.vote', [{ kind: 'polls.poll', id: card.id, title }]))) navigate(href);
  };
  return (
    <div class="chat-card">
      {planner && kind === 'list' ? <ProgressRing done={Number(snap['done'] ?? 0)} total={Number(snap['total'] ?? 0)} /> : <Icon name={icon} size={20} />}
      <span class="chat-card-text">
        <span class="chat-card-title">{title}</span>
        {access ? <AccessLine access={access} /> : null}
        <span class="chat-card-meta">{meta}</span>
      </span>
      {planner && kind === 'poll' ? (
        <Button size="xs" variant="secondary" icon="vote" aria-label={t('chat.msg.voteOn', { title })} onClick={vote}>
          {t('chat.msg.vote')}
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" onClick={() => navigate(href)}>
        {kind === 'list' ? t('chat.msg.viewList') : t('chat.msg.openPage')}
      </Button>
    </div>
  );
}

/** "Add as task": the message's words go to the Planner's add-task. */
async function addAsTask(c: Conversation, m: Message, text: string): Promise<void> {
  const ref = { ...messageRef(c, m), title: text.trim().slice(0, 2000) };
  if (!(await runHidden('planner.add-task', [ref]))) toast({ message: t('chat.msg.addTaskMissing'), tone: 'error' });
}

/** A reaction as shown: sealed ones (end-to-end chats) once opened here, a lock until then. */
function shownEmoji(value: string): string {
  return isSealedValue(value) ? reactionText(value) || '🔒' : value;
}

function Reactions({ c, m }: Readonly<{ c: Conversation; m: Message }>) {
  if (!m.reactions.length) return null;
  const groups = new Map<string, string[]>();
  for (const r of m.reactions) groups.set(shownEmoji(r.emoji), [...(groups.get(shownEmoji(r.emoji)) ?? []), r.display_name || memberName(c, r.username)]);
  return (
    <div class="chat-reactions">
      {[...groups.entries()].map(([emoji, names]) => {
        const mine = m.reactions.some((r) => shownEmoji(r.emoji) === emoji && r.username === me.value);
        return (
          <button
            key={emoji}
            type="button"
            class={`chat-reaction ${mine ? 'chat-reaction-mine' : ''}`}
            aria-pressed={mine}
            title={names.join(', ')}
            aria-label={t('chat.msg.reactionBy', { emoji, names: names.join(', ') })}
            onClick={() => void react(c, m, emoji)}
          >
            <span aria-hidden="true">{emoji}</span> {names.length}
          </button>
        );
      })}
    </div>
  );
}

/** What goes to the server for a reaction: in an end-to-end chat, sealed (my own stored one again to take it off). */
async function reactionValue(c: Conversation, m: Message, emoji: string): Promise<string> {
  if (!e2eeFlag() || !isE2EChat(c)) return emoji;
  const mine = m.reactions.find((r) => r.username === me.value);
  if (mine && isSealedValue(mine.emoji) && reactionText(mine.emoji) === emoji) return mine.emoji;
  const { sealReaction } = await import('../e2ee/messages');
  return sealReaction(c.id, m.id, emoji);
}

async function react(c: Conversation, m: Message, emoji: string): Promise<void> {
  try {
    await chatApi.react(c.id, m.id, await reactionValue(c, m, emoji));
  } catch (error) {
    toast({ message: error instanceof Error ? error.message : t('chat.msg.failed'), tone: 'error' });
  }
}

function quoteFor(data: Thread, c: Conversation, replyTo: string): { name: string; text: string } | null {
  const target = data.messages.value.find((x) => x.id === replyTo);
  if (!target) return null;
  const body = bodyText(textOf(target).body);
  let text = body;
  if (!text && target.msg_type === 'gif') text = t('chat.list.gif');
  if (!text && target.metadata?.attachments?.length) text = t('chat.list.attachment');
  return { name: senderName(c, target), text: text || t('chat.msg.message') };
}

function messageMenu(c: Conversation, m: Message, data: Thread, onPickEmoji: () => void, onSave: (index: number) => void, planner = false): MenuEntry[] {
  const mine = m.sender_username === me.value;
  const shown = textOf(m);
  const text = bodyText(shown.body);
  const atts = isV2Message(m) ? [] : (m.metadata?.attachments ?? []);
  const sealed = sealedFiles(m);
  const pinned = data.pins.value.some((p) => p.message_id === m.id);
  const editable = mine && m.msg_type === 'text' && !atts.length && !(m.metadata?.attachments ?? []).length && (shown.state === 'ok' || shown.state === 'plain');
  const entries: MenuEntry[] = [
    { id: 'react', label: t('chat.msg.addReaction'), icon: 'smile', run: onPickEmoji },
    {
      id: 'reply',
      label: t('chat.msg.reply'),
      icon: 'reply',
      run: () => replyTo(c, m),
    },
  ];
  if (text) {
    entries.push({
      id: 'copy',
      label: t('chat.msg.copy'),
      icon: 'copy',
      run: async () => {
        await navigator.clipboard.writeText(text);
        toast({ message: t('chat.msg.copied'), tone: 'success' });
      },
    });
  }
  if (editable) {
    entries.push({
      id: 'edit',
      label: t('chat.msg.edit'),
      icon: 'pencil',
      run: () => {
        const state = composerFor(c.id);
        const original = toEditable(shown.body);
        state.editing.value = { id: m.id, original };
        state.reply.value = null;
        state.text.value = original;
      },
    });
  }
  entries.push(
    { id: 'forward', label: t('chat.msg.forward'), icon: 'forward', run: () => openForward(c.id, [m.id]) },
    {
      id: 'pin',
      label: pinned ? t('chat.msg.unpin') : t('chat.msg.pin'),
      icon: pinned ? 'pin-off' : 'pin',
      run: async () => {
        const result = pinned ? await chatApi.unpin(c.id, m.id) : await chatApi.pin(c.id, m.id);
        data.pins.value = result.pins;
      },
    },
  );
  // Other sections' actions ("Add to list"), when they apply.
  entries.push(...messageActionEntries(c, m));
  if (planner && text) entries.push({ id: 'add-task', label: t('chat.msg.addTask'), icon: 'list-checks', run: () => addAsTask(c, m, text) });
  sealed.forEach((file, index) => {
    entries.push({ id: `dl${index}`, label: t('chat.msg.downloadNamed', { name: file.name }), icon: 'download', run: () => downloadSealed(c, m, file) });
    if (!mine) entries.push({ id: `save${index}`, label: t('chat.msg.saveNamed', { name: file.name }), icon: 'upload', run: () => onSave(index) });
  });
  atts.forEach((att, index) => {
    const name = attachmentName(att);
    entries.push({ id: `dl${index}`, label: t('chat.msg.downloadNamed', { name }), icon: 'download', run: () => navigate(fileUrl(c.id, m.id, index, true)) });
    if ((att.owner_username || m.sender_username) !== me.value) {
      entries.push({ id: `save${index}`, label: t('chat.msg.saveNamed', { name }), icon: 'upload', run: () => onSave(index) });
    }
  });
  entries.push(
    {
      id: 'select',
      label: t('chat.thread.select'),
      icon: 'list-checks',
      run: () => {
        selectMode.value = { convId: c.id, ids: new Set([m.id]) };
      },
    },
    { kind: 'separator' },
    {
      id: 'delete',
      label: t('chat.msg.delete'),
      icon: 'trash',
      danger: true,
      run: async () => {
        const ok = await confirmDialog({ title: t('chat.msg.deleteTitle'), body: t('chat.msg.deleteBody'), confirmLabel: t('chat.msg.delete'), danger: true });
        if (!ok) return;
        await chatApi.remove(c.id, m.id);
        dropMessage(c.id, m.id);
        void reportDeleted(c.id, m.id);
      },
    },
  );
  return entries;
}

function CallNote({ c, m }: Readonly<{ c: Conversation; m: Message }>) {
  const label = bodyText(m.body) || t('chat.msg.missedCall');
  return (
    <div class="chat-callnote" data-msg-id={m.id} tabIndex={-1}>
      <Icon name="phone" size={14} />
      <span>{label}</span>
      <span class="chat-msg-time">{messageTime(m.created_at)}</span>
      <IconButton
        icon="x"
        label={t('chat.msg.deleteNote')}
        size="xs"
        variant="ghost"
        onClick={async () => {
          await chatApi.remove(c.id, m.id);
          dropMessage(c.id, m.id);
        }}
      />
    </div>
  );
}

async function openToken(token: string): Promise<void> {
  try {
    const href = await resolveToken(token);
    if (href) navigate(href);
    else toast({ message: t('chat.msg.tokenMissing', { token }), tone: 'warning' });
  } catch (error) {
    toast({ message: error instanceof Error ? error.message : t('chat.msg.failed'), tone: 'error' });
  }
}

/** A list, poll or meeting named in a message: a button that opens it. */
function tokenButton(token: string): JSX.Element | null {
  if (!mentionTokens(token).length) return null;
  return (
    <button type="button" class="chat-token" onClick={() => void openToken(token)}>
      {token}
    </button>
  );
}

function Body({ m }: Readonly<{ m: Message }>) {
  const shown = textOf(m);
  if (shown.state === 'waiting' && !shown.body) return <p class="chat-msg-note">{t('chat.msg.waitingKey')}</p>;
  if (shown.state === 'failed' && !shown.body) return <p class="chat-msg-note chat-msg-note-error">{t('chat.msg.cannotDecrypt')}</p>;
  if (!bodyText(shown.body)) return null;
  // References as chips ('@Lakshmi', '$$groceries'); a mention of me stands out. Old explicit forms stay buttons.
  return <div class="chat-msg-text">{richText(shown.body, { refs: { me: me.value }, collab: tokenButton })}</div>;
}

/** The server says this message mentions me (by name, through a group, or @everyone). */
export function mentionsMe(m: Message, mine: string = me.value): boolean {
  return !!mine && m.sender_username !== mine && (m.mentions ?? []).includes(mine);
}

/** What "jump to mentions" looks for on screen. */
function mentionMark(m: Message): Record<string, string> {
  return mentionsMe(m) ? { 'data-mention-me': '' } : {};
}

export interface BubbleProps {
  readonly m: Message;
  readonly c: Conversation;
  readonly data: Thread;
  readonly first: boolean;
  readonly last: boolean;
  /** The conversation's usernames (no longer needed: references resolve on the server). */
  readonly members?: ReadonlySet<string>;
  readonly receipt: string;
  readonly highlighted: boolean;
  readonly onJump: (id: string) => void;
}

type Image = { readonly url: string; readonly name: string };

function imagesOf(c: Conversation, m: Message): Image[] {
  return (m.metadata?.attachments ?? [])
    .map((att, index) => ({ att, index }))
    .filter(({ att }) => ['image', 'gif'].includes(kindOf(att)))
    .map(({ att, index }) => ({ url: fileUrl(c.id, m.id, index), name: attachmentName(att) }));
}

/** One link that downloads every attachment (…/file?i=0&i=1&dl=1). */
function downloadAllUrl(c: Conversation, m: Message, count: number): string {
  const extra = Array.from({ length: count - 1 }, (_unused, at) => '&i=' + String(at + 1)).join('');
  return fileUrl(c.id, m.id, 0) + extra + '&dl=1';
}

function Attachments({ c, m, onSave }: Readonly<{ c: Conversation; m: Message; onSave: (indexes: readonly number[]) => void }>) {
  const atts = m.metadata?.attachments ?? [];
  if (!atts.length) return null;
  const images = imagesOf(c, m);
  return (
    <div class={`chat-atts ${images.length > 1 ? 'chat-atts-grid' : ''}`}>
      {atts.map((att, index) => (
        <AttachmentView key={index} c={c} m={m} att={att} index={index} images={images} onSave={(one) => onSave([one])} />
      ))}
      {atts.length > 1 ? (
        <span class="chat-att-all">
          <a class="btn btn-ghost btn-xs" href={downloadAllUrl(c, m, atts.length)}>
            {t('chat.msg.downloadAll')}
          </a>
          <Button size="xs" variant="ghost" icon="folder" onClick={() => onSave(atts.map((_att, index) => index))}>
            {t('chat.msg.saveAll')}
          </Button>
        </span>
      ) : null}
    </div>
  );
}

function QuoteView({ c, m, data, onJump }: Readonly<{ c: Conversation; m: Message; data: Thread; onJump: (id: string) => void }>) {
  const replyTo = m.reply_to_id;
  if (!replyTo) return null;
  const quote = quoteFor(data, c, replyTo);
  if (!quote) return <span class="chat-quote chat-quote-missing">{t('chat.msg.replyTo')}</span>;
  return (
    <button type="button" class="chat-quote" onClick={() => onJump(replyTo)} aria-label={t('chat.msg.jumpToReply', { name: quote.name })}>
      <span class="chat-quote-name">{quote.name}</span>
      <span class="chat-quote-text">{quoteRuns(quote.text, me.value)}</span>
    </button>
  );
}

function BubbleContent({ c, m, data, onJump, onSave }: Readonly<{ c: Conversation; m: Message; data: Thread; onJump: (id: string) => void; onSave: (indexes: readonly number[]) => void }>) {
  const mine = m.sender_username === me.value;
  return (
    <div class={`chat-bubble ${mine ? 'chat-bubble-mine' : 'chat-bubble-theirs'}`}>
      {m.forwarded_from ? (
        <span class="chat-forwarded">
          <Icon name="forward" size={12} /> {t('chat.msg.forwarded')}
        </span>
      ) : null}
      <QuoteView c={c} m={m} data={data} onJump={onJump} />
      {m.msg_type === 'gif' ? <GifView m={m} /> : null}
      {isV2Message(m) ? (
        <SealedFiles c={c} m={m} mine={mine} onSave={onSave} onView={(url, name) => openImageViewer([{ url, name }], 0)} />
      ) : (
        <Attachments c={c} m={m} onSave={onSave} />
      )}
      <CardView m={m} />
      <Body m={m} />
      <UnverifiedNote c={c} m={m} />
      <SealedLaterNote c={c} m={m} />
      {m.edited_at ? <span class="chat-edited">{t('chat.msg.edited')}</span> : null}
    </div>
  );
}

function MetaLine({ m, show, receipt }: Readonly<{ m: Message; show: boolean; receipt: string }>) {
  if (!show && !receipt) return null;
  return (
    <div class="chat-msg-meta">
      <time dateTime={m.created_at} title={fullTime(m.created_at)}>
        {messageTime(m.created_at)}
      </time>
      {receipt ? <span class="chat-receipt">{receipt}</span> : null}
    </div>
  );
}

function replyTo(c: Conversation, m: Message): void {
  composerFor(c.id).reply.value = { id: m.id, quote: replyQuote(textOf(m).body) };
}

function HoverTools({ c, m, entries, anchor }: Readonly<{ c: Conversation; m: Message; entries: () => MenuEntry[]; anchor: { current: HTMLDivElement | null } }>) {
  return (
    <div class="chat-msg-tools" role="toolbar" aria-label={t('chat.msg.actions')} ref={anchor}>
      {QUICK_REACTIONS.map((emoji) => (
        <button key={emoji} type="button" class="chat-quick-react" aria-label={t('chat.msg.reactWith', { emoji })} onClick={() => void react(c, m, emoji)}>
          {emoji}
        </button>
      ))}
      <IconButton icon="reply" label={t('chat.msg.reply')} size="xs" variant="ghost" onClick={() => replyTo(c, m)} />
      {/* Opening the menu makes this message the selection (the command bar offers its actions too). */}
      <span class="chat-msg-more" onClickCapture={() => selectMessages(c, [m])}>
        <MenuButton entries={entries()} label={t('chat.msg.more')} icon="more" variant="ghost" size="xs" />
      </span>
    </div>
  );
}

function SaveToAird({ c, m, indexes, onDone }: Readonly<{ c: Conversation; m: Message; indexes: readonly number[] | null; onDone: () => void }>) {
  if (!indexes?.length) return null;
  return (
    <FileBrowserDialog
      open
      mode="folder"
      title={t('chat.msg.saveTitle')}
      confirmLabel={t('chat.msg.saveHere')}
      onClose={onDone}
      onPick={(picked) => {
        onDone();
        // End to end: opened here and saved as plain copies (the person agreed first).
        const save = isV2Message(m) ? import('../e2ee/save').then((e2ee) => e2ee.savePlainCopies(c, m, indexes, picked[0]?.path ?? '')) : saveToAird(c, m, indexes, picked[0]?.path ?? '');
        save.catch((error: unknown) =>
          toast({ message: error instanceof Error ? error.message : t('chat.msg.failed'), tone: 'error' }),
        );
      }}
    />
  );
}

function rowClass(m: Message, first: boolean, last: boolean, highlighted: boolean, ticked: boolean): string {
  const mine = m.sender_username === me.value;
  return [
    'chat-msg',
    mine ? 'chat-msg-mine' : 'chat-msg-theirs',
    first ? 'chat-msg-first' : '',
    last ? 'chat-msg-last' : '',
    highlighted ? 'chat-msg-highlight' : '',
    ticked ? 'chat-msg-ticked' : '',
    // A mark at the side of a message that mentions me.
    mentionsMe(m) ? 'chat-msg-mentioned' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

function senderAvatar(c: Conversation, m: Message): { username: string; name: string; avatarUrl: string } {
  return { username: m.sender_username, name: senderName(c, m), avatarUrl: `/api/avatar/${encodeURIComponent(m.sender_username)}` };
}

export function MessageBubble({ m, c, data, first, last, receipt, highlighted, onJump }: BubbleProps) {
  const menuAt = useSignal<{ x: number; y: number } | null>(null);
  const picking = useSignal(false);
  const saving = useSignal<readonly number[] | null>(null);
  const pickerAnchor = useRef<HTMLDivElement>(null);
  const planner = useMe()?.flags['planner'] === true;
  const mode = selectMode.value;
  const selecting = mode?.convId === c.id;
  const swipe = useMessageSwipe(() => replyTo(c, m), !selecting && m.msg_type !== 'missed' && m.msg_type !== 'call');
  // Right-click, or a long press on touch: the message's menu.
  const longPress = useLongPress<HTMLDivElement>((point) => {
    if (selectMode.peek()?.convId !== c.id) {
      selectMessages(c, [m]);
      menuAt.value = point;
    }
  });
  if (m.msg_type === 'missed' || m.msg_type === 'call') return <CallNote c={c} m={m} />;
  const theirsInGroup = m.sender_username !== me.value && c.kind === 'group';
  const ticked = selecting && mode.ids.has(m.id);
  const toggleTick = (): void => {
    if (!mode) return;
    const ids = new Set(mode.ids);
    if (ids.has(m.id)) ids.delete(m.id);
    else ids.add(m.id);
    selectMode.value = { convId: c.id, ids };
  };
  const onSave = (indexes: readonly number[]): void => {
    // An end-to-end file's copy in Files is plain: say so first.
    if (isV2Message(m)) void import('../e2ee/save').then(async (e2ee) => { if (!(await e2ee.saveEncrypted(c, m, indexes)) && (await confirmPlainCopy())) saving.value = indexes; });
    else saving.value = indexes;
  };
  const entries = (): MenuEntry[] => messageMenu(c, m, data, () => (picking.value = true), (index) => onSave([index]), planner);
  return (
    <div
      class={rowClass(m, first, last, highlighted, ticked)}
      data-msg-id={m.id}
      {...mentionMark(m)}
      tabIndex={-1}
      draggable
      onDragStart={(event) => {
        if (swipe.finger.current) {
          event.preventDefault();
          return;
        }
        beginDrag({ kind: 'chat', id: c.id, title: conversationName(c), quote: bodyText(m.body) }, event);
      }}
      onDragEnd={() => endDrag()}
      onClick={selecting ? toggleTick : undefined}
      {...withLongPress(swipe.handlers, longPress)}
    >
      <SwipeReplyHint swipe={swipe.swipe} />
      <div class="chat-msg-slide" style={swipe.swipe.offset ? { transform: slideTransform(swipe.swipe.offset) } : undefined}>
        <div class="chat-swipe-pad" aria-hidden="true" />
        {selecting ? <input type="checkbox" class="checkbox checkbox-sm chat-msg-check" checked={ticked} onChange={toggleTick} aria-label={t('chat.msg.selectOne')} /> : null}
        {theirsInGroup ? <span class="chat-msg-avatar">{last ? <Avatar person={senderAvatar(c, m)} size={28} label="" /> : null}</span> : null}
        <div class="chat-msg-stack">
          {first && theirsInGroup ? <span class="chat-msg-name">{senderName(c, m)}</span> : null}
          <BubbleContent c={c} m={m} data={data} onJump={onJump} onSave={onSave} />
          <Reactions c={c} m={m} />
          <MetaLine m={m} show={last} receipt={receipt} />
        </div>
        {selecting ? null : <HoverTools c={c} m={m} entries={entries} anchor={pickerAnchor} />}
      </div>
      <Menu anchor={menuAt.value ? pointAnchor(menuAt.value.x, menuAt.value.y) : null} open={menuAt.value !== null} onClose={() => (menuAt.value = null)} entries={menuAt.value ? entries() : []} label={t('chat.msg.actions')} />
      <Popover anchor={pickerAnchor.current} open={picking.value} onClose={() => (picking.value = false)} role="dialog" label={t('chat.msg.addReaction')} focus>
        <EmojiPicker
          onPick={(emoji) => {
            picking.value = false;
            void react(c, m, emoji);
          }}
          onClose={() => (picking.value = false)}
        />
      </Popover>
      <SaveToAird c={c} m={m} indexes={saving.value} onDone={() => (saving.value = null)} />
    </div>
  );
}

function localStatus(l: LocalSend): string {
  if (l.waitingForKey) return t('chat.msg.waitingKey');
  if (l.progress !== undefined && l.state === 'sending') return t('chat.msg.uploading', { pct: Math.round(l.progress * 100) });
  return t('chat.msg.sending');
}

function LocalMeta({ l, c }: Readonly<{ l: LocalSend; c: Conversation }>) {
  if (l.state !== 'failed') {
    return (
      <div class="chat-msg-meta" aria-live="polite">
        <span class="chat-receipt chat-receipt-pending">{localStatus(l)}</span>
        {l.kind === 'files' || l.kind === 'voice' ? (
          <Button size="xs" variant="link" onClick={() => stopUpload(c.id)}>
            {t('chat.msg.stop')}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div class="chat-msg-meta" aria-live="polite">
      <span class="chat-receipt chat-receipt-failed">{l.error ? t('chat.msg.notSentWhy', { why: l.error }) : t('chat.msg.notSent')}</span>
      {l.kind === 'text' ? (
        <Button size="xs" variant="link" onClick={() => retryLocal(c.id, l.id)}>
          {t('chat.msg.retry')}
        </Button>
      ) : null}
      <Button size="xs" variant="link" onClick={() => dropLocal(c.id, l.id)}>
        {t('chat.msg.discard')}
      </Button>
    </div>
  );
}

function LocalFiles({ l }: Readonly<{ l: LocalSend }>) {
  if (!l.files?.length) return null;
  return (
    <ul class="chat-local-files">
      {l.files.map((f) => (
        <li key={f.name}>
          <Icon name={l.kind === 'voice' ? 'mic' : 'file'} size={14} /> {f.name}
        </li>
      ))}
    </ul>
  );
}

/** A send of mine the server hasn't confirmed: progress, the key wait, or Retry. */
export function LocalBubble({ l, c }: Readonly<{ l: LocalSend; c: Conversation }>) {
  const failed = l.state === 'failed';
  const uploading = l.progress !== undefined && !failed;
  return (
    <div class={`chat-msg chat-msg-mine chat-msg-first chat-msg-last chat-msg-local ${failed ? 'chat-msg-failed' : ''}`} data-local-id={l.id}>
      <div class="chat-msg-stack">
        <div class="chat-bubble chat-bubble-mine">
          {l.gifUrl ? <LoopGif src={l.gifUrl} alt={l.body || 'GIF'} /> : null}
          <LocalFiles l={l} />
          {l.kind !== 'gif' && bodyText(l.body) ? <div class="chat-msg-text">{richText(l.body, { refs: { me: me.value } })}</div> : null}
          {uploading ? <progress class="progress progress-primary w-full" value={l.progress} max={1} aria-label={localStatus(l)} /> : null}
        </div>
        <LocalMeta l={l} c={c} />
      </div>
    </div>
  );
}
