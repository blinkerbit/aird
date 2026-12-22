// The end-to-end bits the chat screen shows (docs/build-notes/e2ee-built-D.md): the badge
// beside a conversation's name, the notice when this device has no keys for
// it, a version 2 message's files and card words, and the warning when a
// message's sender couldn't be confirmed. No crypto here: files open through
// ./files when the person asks (pictures' thumbnails as they come on screen).
import { useSignal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { E2EEBadge, LockedNotice, type LockedReason } from '@kit/e2ee';
import { Icon } from '@kit/icons';
import { LOCKED, OPENING, openedText } from '@kit/ref';
import { toast } from '@kit/toast';
import { Tooltip } from '@kit/tooltip';
import { t } from '@shell';
import { findRef } from '../data/refs';
import { memberName } from '../data/store';
import type { Conversation, Message } from '../data/types';
import { chatSpaceOf } from './lib';
import { e2eeFlag, isE2EChat, isSealedValue, isV2Message, keysState, opened, statuses, type SealedFile } from './state';
import type { SpaceStatus } from '@lib/e2ee';

const ON: SpaceStatus = { e2e: true, ready: true, waiting: [], epoch: 1 };

function sizeLabel(bytes: number): string {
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

/** The status the badge shows: the space's, or "on" from the list until it loads. */
export function chatStatus(c: Conversation): SpaceStatus | null {
  return statuses.value.get(c.id) ?? (c.e2ee === 'e2e' ? ON : null);
}

/** "🔒 End-to-end" or "Not end-to-end yet: waiting for X", beside the conversation's name (flag on only). */
export function ChatBadge({ c, compact = false }: Readonly<{ c: Conversation; compact?: boolean }>) {
  const state = keysState.value;
  useEffect(() => {
    if (!e2eeFlag() || state === 'disabled') return;
    void chatSpaceOf(c.id)
      .then((space) => space.refresh())
      .catch(() => undefined);
  }, [c.id, state]);
  if (!e2eeFlag() || c.request) return null;
  return <E2EEBadge status={chatStatus(c)} nameOf={(user) => memberName(c, user)} compact={compact} class="chat-e2ee-badge" />;
}

/** Why this device can't read or write an end-to-end chat, or null when it can. */
export function lockedReasonFor(c: Conversation): LockedReason | null {
  if (!e2eeFlag() || !isE2EChat(c)) return null;
  const state = keysState.value;
  if (state === 'off') return 'off';
  if (state === 'locked' || state === 'pending') return 'locked';
  const error = statuses.value.get(c.id)?.error;
  if (error === 'no_key' || error === 'not_member') return error;
  return null;
}

/** The notice above the messages when this device has no keys for the chat. */
export function ChatLocked({ c }: Readonly<{ c: Conversation }>) {
  const reason = lockedReasonFor(c);
  if (!reason) return null;
  return (
    <div class="chat-e2ee-locked">
      <LockedNotice reason={reason} />
    </div>
  );
}

/** A version 2 message's sender couldn't be confirmed (no signature from one of their devices). */
export function UnverifiedNote({ c, m }: Readonly<{ c: Conversation; m: Message }>) {
  const got = opened.value.get(m.id);
  if (!got || got.verified) return null;
  return (
    <span class="chat-e2ee-unverified" role="note" title={t('chat.e2ee.unverifiedDetail', { name: memberName(c, m.sender_username) })}>
      <Icon name="shield-alert" size={12} /> {t('chat.e2ee.unverified')}
    </span>
  );
}

/**
 * An old message sealed later by a member's device (./seal-history): a quiet
 * lock whose popup says it was sent before the chat was end to end, and who
 * sealed it. Not a warning: its signature checked out.
 */
export function SealedLaterNote({ c, m }: Readonly<{ c: Conversation; m: Message }>) {
  const got = opened.value.get(m.id);
  if (!got?.verified || !got.sealedBy) return null;
  const label = t('chat.e2ee.sealedLater');
  return (
    <Tooltip label={t('chat.e2ee.sealedLaterDetail', { name: memberName(c, got.sealedBy) })}>
      <span class="chat-e2ee-sealed-later" role="note" tabIndex={0} aria-label={label}>
        <Icon name="lock" size={11} />
      </span>
    </Tooltip>
  );
}

/** The card's words from the sealed message (the server keeps only its kind, id and counts). */
export function sealedCardTitle(m: Message): string {
  return opened.value.get(m.id)?.payload.card?.title ?? '';
}

/** The field an item's sealed title is under, in its own space `<kind>:<id>` (docs/build-notes/e2ee-built-G.md). */
const CARD_FIELD: Readonly<Record<string, string>> = { list: 'title', poll: 'question', meet: 'title' };

/**
 * A card's title as shown. Flag off: the title, or the kind, as before. Flag
 * on: the words from the sealed message; else a title sealed in the item's
 * own space (an end-to-end list, poll or meeting) opened here; else the plain
 * title; and "A list", "A poll" or "Meeting" until one opens.
 */
export function cardTitle(m: Message, card: { readonly kind: string; readonly id: string; readonly title?: string | null }): string {
  const kind = card.kind.toLowerCase();
  const own = card.title ?? '';
  if (!e2eeFlag()) return own || kind;
  const words = CARD_FIELD[kind] ? t(`chat.e2ee.card.${kind}`) : kind;
  const sealed = sealedCardTitle(m);
  if (sealed) return sealed;
  // A card posted without its title (from a device without keys, or before cards went in sealed):
  // the title the chat's refs hold for the item, opened here like any other.
  const title = own || (CARD_FIELD[kind] ? (findRef(m.conversation_id, kind, card.id)?.title ?? '') : '');
  if (!isSealedValue(title)) return title || words;
  const field = CARD_FIELD[kind];
  if (!field) return words;
  const shown = openedText({ title, space: `${kind}:${card.id}`, field });
  return !shown || shown === OPENING || shown === LOCKED ? words : shown;
}

/** The files listed in a version 2 message, once it is open here. */
export function sealedFiles(m: Message): readonly SealedFile[] {
  return opened.value.get(m.id)?.payload.files ?? [];
}

/** "Save a plain copy?": the copy in Files isn't end-to-end. */
export function confirmPlainCopy(): Promise<boolean> {
  return confirmDialog({ title: t('chat.e2ee.plainCopyTitle'), body: t('chat.e2ee.plainCopyBody'), confirmLabel: t('chat.e2ee.plainCopyConfirm') });
}

function failed(error: unknown): void {
  const tooBig = (error as { name?: string } | null)?.name === 'FileTooBig';
  toast({ message: tooBig ? t('chat.e2ee.tooBig') : t('chat.e2ee.openFailed'), tone: 'error' });
}

/** Open and save one file under its own name. */
export async function downloadSealed(c: Conversation, m: Message, file: SealedFile): Promise<void> {
  const files = await import('./files');
  const index = files.indexOfObject(m.metadata?.attachments ?? [], file.id);
  if (index < 0) throw new Error('missing');
  await files.saveFile(c.id, m.id, index, file);
}

const isPicture = (f: SealedFile) => f.type.startsWith('image/');
const isMedia = (f: SealedFile) => f.voice === true || f.type.startsWith('audio/') || f.type.startsWith('video/');

function Picture({ c, m, file, onOpen }: Readonly<{ c: Conversation; m: Message; file: SealedFile; onOpen: (url: string) => void }>) {
  const src = useSignal('');
  const broken = useSignal(false);
  useEffect(() => {
    let made = '';
    let gone = false;
    void (async () => {
      const files = await import('./files');
      const atts = m.metadata?.attachments ?? [];
      const thumbAt = file.thumb ? files.indexOfObject(atts, file.thumb) : -1;
      const at = files.indexOfObject(atts, file.id);
      const blob =
        thumbAt >= 0 ? await files.openFile(c.id, m.id, thumbAt, file, files.MAX_PICTURE_BYTES, 'thumb') : await files.openFile(c.id, m.id, at, file, files.MAX_PICTURE_BYTES);
      made = URL.createObjectURL(blob);
      if (gone) URL.revokeObjectURL(made);
      else src.value = made;
    })().catch(() => (broken.value = true));
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [c.id, m.id, file.id]);
  if (broken.value) return <FileRow c={c} m={m} file={file} />;
  return (
    <button
      type="button"
      class="chat-att-image chat-e2ee-image"
      aria-label={t('chat.msg.viewImage', { name: file.name })}
      onClick={() => {
        void (async () => {
          const files = await import('./files');
          const at = files.indexOfObject(m.metadata?.attachments ?? [], file.id);
          const blob = await files.openFile(c.id, m.id, at, file, files.MAX_PICTURE_BYTES);
          onOpen(URL.createObjectURL(blob));
        })().catch(failed);
      }}
    >
      {src.value ? <img src={src.value} alt={file.name} decoding="async" /> : <span class="chat-e2ee-image-wait">{t('chat.e2ee.opening')}</span>}
    </button>
  );
}

function Media({ c, m, file }: Readonly<{ c: Conversation; m: Message; file: SealedFile }>) {
  const src = useSignal('');
  const closer = useSignal<(() => void) | null>(null);
  useEffect(() => () => closer.value?.(), []);
  const video = file.type.startsWith('video/');
  if (src.value) {
    return video ? (
      <video class="chat-att-video" controls autoPlay src={src.value} aria-label={file.name} />
    ) : (
      <div class="chat-att-voice">
        <Icon name="mic" size={16} />
        <audio controls autoPlay src={src.value} aria-label={file.voice ? t('chat.msg.voiceMessage') : file.name} />
      </div>
    );
  }
  const play = async (): Promise<void> => {
    try {
      const files = await import('./files');
      const at = files.indexOfObject(m.metadata?.attachments ?? [], file.id);
      const opened = await files.playFile(c.id, m.id, at, file);
      closer.value = () => opened.close();
      src.value = opened.src;
    } catch (error) {
      failed(error);
    }
  };
  return (
    <div class="chat-att-file chat-e2ee-media">
      <Icon name={video ? 'video' : 'mic'} size={20} />
      <span class="chat-att-file-text">
        <span class="chat-att-name" title={file.name}>
          {file.voice ? t('chat.msg.voiceMessage') : file.name}
        </span>
        <span class="chat-att-size">{sizeLabel(file.size)}</span>
      </span>
      <Button size="xs" variant="ghost" onClick={play}>
        {t('chat.e2ee.play')}
      </Button>
    </div>
  );
}

function FileRow({ c, m, file, onSave }: Readonly<{ c: Conversation; m: Message; file: SealedFile; onSave?: () => void }>) {
  return (
    <div class="chat-att-file">
      <Icon name="file" size={20} />
      <span class="chat-att-file-text">
        <span class="chat-att-name" title={file.name}>
          {file.name}
        </span>
        <span class="chat-att-size">{sizeLabel(file.size)}</span>
      </span>
      <IconButton
        icon="download"
        label={t('chat.msg.downloadNamed', { name: file.name })}
        size="xs"
        variant="ghost"
        onClick={() => downloadSealed(c, m, file).catch(failed)}
      />
      {onSave ? <IconButton icon="upload" label={t('chat.msg.saveToAird')} size="xs" variant="ghost" onClick={onSave} /> : null}
    </div>
  );
}

/** A version 2 message's files: pictures, voice notes and videos to play, other files to download. */
export function SealedFiles({ c, m, mine, onSave, onView }: Readonly<{ c: Conversation; m: Message; mine: boolean; onSave: (indexes: readonly number[]) => void; onView: (url: string, name: string) => void }>) {
  if (!isV2Message(m)) return null;
  const got = opened.value.get(m.id);
  const files = got?.payload.files ?? [];
  if (!got) {
    return (m.metadata?.attachments?.length ?? 0) > 0 ? <p class="chat-msg-note">{t('chat.e2ee.lockedFiles')}</p> : null;
  }
  if (!files.length) return null;
  return (
    <div class={`chat-atts ${files.filter(isPicture).length > 1 ? 'chat-atts-grid' : ''}`}>
      {files.map((file, index) => {
        if (isPicture(file)) return <Picture key={file.id} c={c} m={m} file={file} onOpen={(url) => onView(url, file.name)} />;
        if (isMedia(file)) return <Media key={file.id} c={c} m={m} file={file} />;
        return <FileRow key={file.id} c={c} m={m} file={file} {...(mine ? {} : { onSave: () => onSave([index]) })} />;
      })}
    </div>
  );
}
