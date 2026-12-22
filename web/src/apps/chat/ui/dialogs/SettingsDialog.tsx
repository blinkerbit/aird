// A conversation's details. Groups: photo, name, mute, people, leave, delete.
// Direct chats: the other person, mute, delete. Every change updates the
// chat list at once. Any accepted member may rename a group or change its
// photo (there are no admins in chat).
import type { JSX } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { Avatar, pictureAddress } from '@kit/avatar';
import { Button } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, TextField } from '@kit/field';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate } from '@shell';
import { t } from '@lib/i18n';
import { chatApi } from '../../data/api';
import { activeId, conversation, dockId, patchConversation, removeConversation } from '../../data/store';
import type { Conversation } from '../../data/types';
import { e2eeFlag, isE2EChat, photoUrl, titleText } from '../../e2ee/state';
import type { DialogBaseProps } from './base';
import { openImageViewer } from './host';
import { MemberSection } from './members';
import { conversationPerson, errorText, ListPending, nameOf, personOf, presenceOf, useBusy, useChatList } from './shared';

type SettingsProps = DialogBaseProps<undefined> & { readonly convId: string };

export const MAX_TITLE = 80;
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

/** The conversation is gone: out of the list, the screen and the dock. */
function forget(id: string): void {
  removeConversation(id);
  if (activeId.value === id) navigate('/chat');
  if (dockId.value === id) dockId.value = '';
}

function MuteSwitch({ c }: Readonly<{ c: Conversation }>): JSX.Element {
  const [saving, setSaving] = useState(false);
  const change = (muted: boolean): void => {
    patchConversation(c.id, { muted });
    setSaving(true);
    chatApi.mute(c.id, muted).then(
      () => setSaving(false),
      (error: unknown) => {
        setSaving(false);
        patchConversation(c.id, { muted: !muted });
        toast({ message: t('chat.dialog.muteFailed', { reason: errorText(error) }), tone: 'error' });
      },
    );
  };
  return (
    <Check
      variant="switch"
      label={t('chat.dialog.mute')}
      description={t('chat.dialog.muteHint')}
      checked={c.muted}
      disabled={saving}
      onChange={change}
      class="chat-settings-section"
    />
  );
}

function GroupPhoto({ c }: Readonly<{ c: Conversation }>): JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const name = nameOf(c);

  const upload = (file: File | undefined): void => {
    if (!file) return;
    if (!PHOTO_TYPES.has(file.type)) {
      setError(t('chat.dialog.photoType'));
      return;
    }
    if (file.size > PHOTO_MAX_BYTES) {
      setError(t('chat.dialog.photoSize'));
      return;
    }
    setError(null);
    setUploading(true);
    // An end-to-end group's photo is cleaned and sealed here first.
    const sending = e2eeFlag() && isE2EChat(c)
      ? import('../../e2ee/files').then(({ sealPhoto }) => sealPhoto(c.id, file)).then(({ object, epoch }) => chatApi.setAvatar(c.id, object, epoch))
      : chatApi.setAvatar(c.id, file);
    sending.then(
      ({ conversation: saved }) => {
        setUploading(false);
        patchConversation(c.id, { avatar_url: saved.avatar_url });
        toast({ message: t('chat.dialog.photoSaved'), tone: 'success' });
      },
      (failure: unknown) => {
        setUploading(false);
        setError(errorText(failure));
      },
    );
  };

  const avatar = <Avatar person={conversationPerson(c)} size={72} label="" />;
  return (
    <div class="chat-settings-photo">
      {c.avatar_url ? (
        <button
          type="button"
          class="chat-settings-avatar"
          aria-label={t('chat.dialog.viewPhoto')}
          onClick={() => openImageViewer([{ url: photoUrl(c.avatar_url), name }], 0)}
        >
          {avatar}
        </button>
      ) : (
        avatar
      )}
      <Button variant="soft" size="sm" icon="camera" busy={uploading} onClick={() => input.current?.click()}>
        {c.avatar_url ? t('chat.dialog.changePhoto') : t('chat.dialog.addPhoto')}
      </Button>
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        data-testid="group-photo-input"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          upload(file);
        }}
      />
      {error ? (
        <p class="chat-settings-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function GroupName({ c }: Readonly<{ c: Conversation }>): JSX.Element {
  const [name, setName] = useState(titleText(c.title));
  const [error, setError] = useState<string | null>(null);
  const next = name.trim();

  const save = async (): Promise<void> => {
    if (!next) {
      setError(t('chat.dialog.nameRequired'));
      throw new Error(t('chat.dialog.nameRequired'));
    }
    try {
      // An end-to-end group's name is sealed here (the server keeps only that).
      const sealed = e2eeFlag() && isE2EChat(c) ? await import('../../e2ee/messages').then(({ sealTitle }) => sealTitle(c.id, next)) : next;
      const { conversation: saved } = await chatApi.rename(c.id, sealed);
      patchConversation(c.id, { title: saved.title || sealed });
      setName(titleText(saved.title || sealed) || next);
      setError(null);
    } catch (failure) {
      setError(errorText(failure));
      throw failure;
    }
  };

  return (
    // Enter in the field presses Save (the form's submit button).
    <form class="chat-settings-name" onSubmit={(event) => event.preventDefault()}>
      <TextField
        label={t('chat.dialog.groupName')}
        placeholder={nameOf(c)}
        value={name}
        onValue={(value) => {
          setName(value);
          setError(null);
        }}
        maxLength={MAX_TITLE}
        error={error}
        class="flex-1"
      />
      <Button type="submit" variant="soft" size="md" disabled={next === c.title} onClick={save}>
        {t('chat.dialog.saveName')}
      </Button>
    </form>
  );
}

function DangerZone({ c, onGone }: Readonly<{ c: Conversation; onGone: () => void }>): JSX.Element {
  const leaving = useBusy();
  const deleting = useBusy();
  const name = nameOf(c);
  const group = c.kind === 'group';

  const leave = async (): Promise<void> => {
    const ok = await confirmDialog({ title: t('chat.dialog.leaveTitle'), body: t('chat.dialog.leaveBody'), confirmLabel: t('chat.dialog.leave'), danger: true });
    if (!ok) return;
    leaving.run(async () => {
      await chatApi.leave(c.id);
      forget(c.id);
      toast({ message: t('chat.dialog.left', { name }), tone: 'success' });
      onGone();
    });
  };

  const remove = async (): Promise<void> => {
    const ok = await confirmDialog({
      title: group ? t('chat.dialog.deleteGroupTitle') : t('chat.dialog.deleteDmTitle'),
      body: group ? t('chat.dialog.deleteGroupBody') : t('chat.dialog.deleteDmBody'),
      confirmLabel: t('chat.dialog.delete'),
      danger: true,
    });
    if (!ok) return;
    deleting.run(async () => {
      await chatApi.deleteConversation(c.id);
      forget(c.id);
      toast({ message: t('chat.dialog.deleted', { name }), tone: 'success' });
      onGone();
    });
  };

  return (
    <div class="chat-settings-danger">
      {group ? (
        <Button variant="ghost" icon="log-out" busy={leaving.busy} onClick={() => void leave()}>
          {t('chat.dialog.leave')}
        </Button>
      ) : null}
      <Button variant="danger" icon="trash" busy={deleting.busy} onClick={() => void remove()}>
        {t('chat.dialog.deleteChat')}
      </Button>
    </div>
  );
}

function GroupSettings({ c, onGone }: Readonly<{ c: Conversation; onGone: () => void }>): JSX.Element {
  const online = c.online_count;
  return (
    <div class="chat-settings">
      <section class="chat-settings-identity" aria-label={t('chat.dialog.groupInfo')}>
        <GroupPhoto c={c} />
        <div class="chat-settings-who">
          <GroupName c={c} />
          <p class="text-sm text-fg-muted">
            {online === undefined
              ? t('chat.dialog.memberCount', { count: c.members.length })
              : t('chat.dialog.memberCountOnline', { count: c.members.length, online })}
          </p>
        </div>
      </section>
      <MuteSwitch c={c} />
      <MemberSection c={c} />
      <DangerZone c={c} onGone={onGone} />
    </div>
  );
}

function peerStatus(c: Conversation): string {
  if (c.request === 'incoming') return t('chat.dialog.requestIncoming');
  if (c.request === 'outgoing') return t('chat.dialog.requestOutgoing');
  const state = presenceOf(c.peer_username, c.members.find((m) => m.username === c.peer_username));
  return state === 'online' ? t('core.presence.online') : t('core.presence.offline');
}

function DirectSettings({ c, onGone }: Readonly<{ c: Conversation; onGone: () => void }>): JSX.Element {
  const name = c.peer_display_name || c.peer_username;
  const state = c.request ? undefined : presenceOf(c.peer_username);
  return (
    <div class="chat-settings">
      <section class="chat-settings-identity" aria-label={t('chat.dialog.personInfo')}>
        <button
          type="button"
          class="chat-settings-avatar"
          aria-label={t('chat.dialog.viewProfilePhoto')}
          onClick={() => openImageViewer([{ url: pictureAddress(`/api/avatar/${encodeURIComponent(c.peer_username)}`), name }], 0)}
        >
          <Avatar person={personOf(c.peer_username, name)} size={72} label="" presence={state} />
        </button>
        <div class="chat-settings-who">
          <p class="chat-settings-title">{name}</p>
          <p class="text-sm text-fg-muted">@{c.peer_username}</p>
          <p class="text-sm" role="status">
            {peerStatus(c)}
          </p>
        </div>
      </section>
      <MuteSwitch c={c} />
      <DangerZone c={c} onGone={onGone} />
    </div>
  );
}

export default function SettingsDialog({ convId, open, onDone, onClosed }: Readonly<SettingsProps>): JSX.Element {
  const status = useChatList();
  const c = conversation(convId);
  const close = (): void => onDone(undefined);
  let title = t('chat.dialog.details');
  let body: JSX.Element;
  if (!c && status !== 'ready') {
    body = <ListPending status={status} />;
  } else if (!c) {
    body = <EmptyState icon="message" title={t('chat.dialog.goneTitle')} body={t('chat.dialog.goneBody')} />;
  } else if (c.kind === 'group') {
    title = t('chat.dialog.groupDetails');
    body = <GroupSettings c={c} onGone={close} />;
  } else {
    body = <DirectSettings c={c} onGone={close} />;
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      onClosed={onClosed}
      title={title}
      variant="sheet"
      footer={
        <Button variant="ghost" onClick={close}>
          {t('core.action.close')}
        </Button>
      }
    >
      {body}
    </Dialog>
  );
}
