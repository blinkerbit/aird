// Chat's dialogs, opened from anywhere: the chat screen, the dock and other
// sections. Chat's always-on layer renders <ChatDialogHost/> once on every
// page, so this file stays small: a dialog's code is fetched with import()
// the first time it opens. Each opener resolves when its dialog is answered
// or closed; closing without an answer resolves null, 0 or nothing.
import { signal } from '@preact/signals';
import { Fragment, type ComponentType, type JSX } from 'preact';
import type { EntityRef } from '@contracts/wire.generated';
import { toast } from '@kit/toast';
import { t } from '@lib/i18n';
import { signInToOneDrive } from '@lib/legacy/chat/key-backup';
import type { ChatSearchHit, DialogBaseProps, KeyBackupNext, ViewerImage } from './base';

export type { ChatSearchHit, ViewerImage } from './base';

type DialogModule<A, R> = Promise<{ readonly default: ComponentType<A & DialogBaseProps<R>> }>;

interface Entry {
  readonly id: number;
  readonly open: boolean;
  /** Null while the dialog's code loads. */
  readonly view: ((open: boolean) => JSX.Element) | null;
  /** Answer with the "nothing" value (closeChatDialogs). */
  readonly cancel: () => void;
}

const entries = signal<readonly Entry[]>([]);
let lastId = 0;

function patch(id: number, change: Partial<Entry>): void {
  entries.value = entries.value.map((entry) => (entry.id === id ? { ...entry, ...change } : entry));
}

function drop(id: number): void {
  entries.value = entries.value.filter((entry) => entry.id !== id);
}

/**
 * Shows a dialog and resolves with its answer (`nothing` when dismissed). With
 * settle 'closed' it resolves only once the dialog has finished closing, for
 * what must not start under the modal.
 */
function show<A extends object, R>(load: () => DialogModule<A, R>, args: A, nothing: R, settle: 'answered' | 'closed' = 'answered'): Promise<R> {
  return new Promise<R>((resolve) => {
    const id = ++lastId;
    let answer: { readonly value: R } | null = null;
    const done = (value: R): void => {
      if (answer) return;
      answer = { value };
      if (settle === 'answered') resolve(value);
      patch(id, { open: false });
    };
    const closed = (): void => {
      drop(id);
      resolve(answer ? answer.value : nothing);
    };
    const cancel = (): void => {
      done(nothing);
      resolve(nothing);
    };
    entries.value = [...entries.value, { id, open: true, view: null, cancel }];
    load().then(
      ({ default: View }) => patch(id, { view: (open) => <View {...args} open={open} onDone={done} onClosed={closed} /> }),
      () => {
        drop(id);
        cancel();
        toast({ message: t('chat.dialog.loadFailed'), tone: 'error' });
      },
    );
  });
}

/** Close every chat dialog at once, without animation (signing out, tests). */
export function closeChatDialogs(): void {
  for (const entry of entries.value) entry.cancel();
  entries.value = [];
}

/** Find someone and open (or start) a direct chat. Resolves the conversation id. */
export function openNewChat(): Promise<string | null> {
  return show<object, string | null>(() => import('./NewChatDialog'), {}, null);
}

/** Name a group and pick its people. Resolves the new conversation's id. */
export function openNewGroup(): Promise<string | null> {
  return show<object, string | null>(() => import('./NewGroupDialog'), {}, null);
}

/** A conversation's details: name, photo, people, mute, leave and delete. */
export function openConversationSettings(convId: string): Promise<void> {
  return show<{ readonly convId: string }, undefined>(() => import('./SettingsDialog'), { convId }, undefined);
}

/** Forward messages of one conversation to up to 20 others. */
export function openForward(convId: string, messageIds: readonly string[]): Promise<void> {
  return show<{ readonly convId: string; readonly messageIds: readonly string[] }, undefined>(
    () => import('./ForwardDialog'),
    { convId, messageIds },
    undefined,
  );
}

/** Back up or restore the chat encryption key. */
export async function openKeyBackup(): Promise<void> {
  const next = await show<object, KeyBackupNext>(() => import('./KeyBackupDialog'), {}, undefined, 'closed');
  // OneDrive's own sign-in would sit under the modal, so it starts once the dialog has gone.
  if (next === 'onedrive-sign-in' && (await signInToOneDrive())) await openKeyBackup();
}

/** Pick who to ring, voice or video, then start the call (in the same click). */
export function openGroupCall(convId: string): Promise<void> {
  return show<{ readonly convId: string }, undefined>(() => import('./GroupCallDialog'), { convId }, undefined);
}

/** Full-screen images, starting at `index`. */
export function openImageViewer(images: readonly ViewerImage[], index: number): void {
  if (!images.length) return;
  void show<{ readonly images: readonly ViewerImage[]; readonly index: number }, undefined>(
    () => import('./ImageViewer'),
    { images, index },
    undefined,
  );
}

/** Share items (meetings, polls, lists) into up to 20 chats. Resolves how many chats got them. */
export function openSendToChat(refs: readonly EntityRef[]): Promise<number> {
  return show<{ readonly refs: readonly EntityRef[] }, number>(() => import('./SendToChatDialog'), { refs }, 0);
}

/** Search the messages of every chat. Resolves the message picked. */
export function openChatSearch(): Promise<ChatSearchHit | null> {
  return show<object, ChatSearchHit | null>(() => import('./SearchDialog'), {}, null);
}

function Loading(): JSX.Element {
  return (
    <div class="chat-dialog-loading" role="status" aria-label={t('chat.dialog.loading')}>
      <span class="chat-dialog-loading-pill">
        <span class="loading loading-spinner loading-md" aria-hidden="true" />
      </span>
    </div>
  );
}

/** Renders the open chat dialogs. Mount it once (chat's always-on layer does). */
export function ChatDialogHost(): JSX.Element {
  return (
    <>
      {entries.value.map((entry) =>
        entry.view ? <Fragment key={entry.id}>{entry.view(entry.open)}</Fragment> : <Loading key={entry.id} />,
      )}
    </>
  );
}
