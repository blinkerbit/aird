// A new list, or an existing list's settings: name, description, kind, who can
// open it (the chats it's shared in, people invited one by one, and groups
// whose members get it now and later, with exceptions), whether
// others may edit or pass it on, its group and tags. People it is shared with
// see only the group (theirs) and the list's details.
import { useId, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, RadioGroup, Select, TextArea, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import type { ListRole, ListView } from '@lib/planner/types';
import { navigate, t } from '@shell';
import { UserTagField, useUserTags } from '@shell/parts/tags';
import { removeChat, setChatFollow } from '../data/chats';
import type { GroupRecord, ListChat, ListRecord } from '../data/model';
import { chatsOf, soloPeople, VIEWS } from '../data/model';
import type { ListPatch } from '../data/store';
import { createList, isSealedList, refusal, resendCalendarTitles, updateList } from '../data/store';
import { plannerOn } from '../data/tasks';
import { chatName } from '../e2ee/chat';
import { Meetings } from './Meetings';
import type { PeopleValue } from './PeopleField';
import { groupsPatch, PeopleField, peopleParts, peopleValue } from './PeopleField';

export interface ListDialogProps {
  readonly open: boolean;
  /** null: a new list. */
  readonly list: ListRecord | null;
  readonly groups: readonly GroupRecord[];
  /** The group a new list goes in. */
  readonly groupId?: string | null;
  readonly me: string;
  readonly onClose: () => void;
}

export function ListDialog(props: Readonly<ListDialogProps>) {
  const { open, list, onClose } = props;
  return (
    <Dialog open={open} onClose={onClose} title={list ? t('lists.settings.title') : t('lists.new.title')} size="md" variant="sheet" dismissable={false}>
      {open ? <ListForm key={list?.id ?? 'new'} {...props} /> : null}
    </Dialog>
  );
}

function ListForm({ list, groups, groupId, me, onClose }: Readonly<ListDialogProps>) {
  const owner = list === null || list.mine;
  const [title, setTitle] = useState(list?.title ?? '');
  const [notes, setNotes] = useState(list?.notes ?? '');
  const [kind, setKind] = useState<'todo' | 'bullet'>(list?.kind ?? 'todo');
  const [visibility, setVisibility] = useState<'public' | 'private'>(list?.visibility ?? 'private');
  const [chats, setChats] = useState<readonly ListChat[]>(() => chatsOf(list ?? {}));
  // Only the people invited one by one: the server keeps the chats' people whatever is sent.
  const [people, setPeople] = useState<PeopleValue>(() => peopleValue(soloPeople(list?.participants ?? [], chatsOf(list ?? {})), list?.groups ?? [], list?.except ?? []));
  const [readOnly, setReadOnly] = useState(list?.readOnly ?? false);
  const [forward, setForward] = useState(list?.allowForward ?? false);
  const [group, setGroup] = useState(list ? list.groupId ?? '' : groupId ?? '');
  const [error, setError] = useState<string | null>(null);
  const tags = useUserTags(list?.tagIds ?? []);
  const mine = groups.filter((entry) => entry.mine);
  // Planner: roles of the people on it, the view everyone starts in, and what calendars say of its tasks.
  const planner = plannerOn();
  const [roles, setRoles] = useState<Readonly<Record<string, ListRole>>>(() => list?.roles ?? {});
  const [view, setView] = useState<ListView>(list?.view ?? 'outline');
  const [hideTitles, setHideTitles] = useState(list?.hideCalendarTitles ?? false);

  const save = async () => {
    if (owner && !title.trim()) {
      setError(t('lists.settings.needTitle'));
      throw new Error('title');
    }
    const patch: { -readonly [K in keyof ListPatch]: ListPatch[K] } = {};
    if (owner) {
      patch.title = title.trim();
      patch.notes = notes;
      patch.kind = kind;
      patch.visibility = visibility;
      // A public list: nobody one by one, no groups.
      const shared = visibility === 'private' ? people : peopleValue([]);
      patch.participants = peopleParts(shared).usernames;
      Object.assign(patch, groupsPatch(shared, list?.groups ?? [], list?.except ?? []));
      patch.readOnly = readOnly;
      patch.allowForward = forward;
      if (tags.send) patch.tagIds = await tags.ids();
      if (planner) Object.assign(patch, plannerPatch(list, { roles, view, hideTitles }));
    }
    if (group !== (list?.groupId ?? '')) patch.groupId = group || null;
    try {
      if (list === null) {
        const handle = createList({ ...patch, title: title.trim() });
        const outcome = await handle.done;
        const id = outcome.created['list'];
        onClose();
        if (id) navigate(`/lists?id=${encodeURIComponent(id)}`);
        return;
      }
      if (Object.keys(patch).length) await updateList(list.id, patch).queued;
      titlesBack(list.id, patch);
      onClose();
    } catch (failure) {
      setError(refusal(failure));
      throw failure;
    }
  };

  return (
    <form
      class="lists-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save().catch(() => undefined);
      }}
    >
      {owner ? (
        <>
          <TextField label={t('lists.settings.name')} value={title} onValue={setTitle} required maxLength={200} autoFocus />
          <TextArea label={t('lists.settings.description')} value={notes} onValue={setNotes} rows={2} />
          <RadioGroup
            label={t('lists.settings.kind')}
            value={kind}
            onChange={setKind}
            options={[
              { value: 'todo', label: t('lists.settings.todo'), description: t('lists.settings.todoHint') },
              { value: 'bullet', label: t('lists.settings.bullet'), description: t('lists.settings.bulletHint') },
            ]}
          />
          <RadioGroup
            label={t('lists.settings.who')}
            value={visibility}
            onChange={setVisibility}
            options={[
              { value: 'private', label: t('lists.settings.private'), description: t('lists.settings.privateHint') },
              { value: 'public', label: t('lists.settings.public'), description: t('lists.settings.publicHint') },
            ]}
          />
          {visibility === 'private' ? <SharedWith listId={list?.id ?? null} chats={chats} onChats={setChats} people={people} onPeople={setPeople} me={me} /> : null}
          <Check label={t('lists.settings.readOnly')} description={t('lists.settings.readOnlyHint')} checked={readOnly} onChange={setReadOnly} variant="switch" />
          <Check label={t('lists.settings.forward')} description={t('lists.settings.forwardHint')} checked={forward} onChange={setForward} variant="switch" />
          <UserTagField tags={tags} hint={t('lists.settings.tagsHint')} />
          {planner ? <PlannerSettings list={list} people={visibility === 'private' ? peopleParts(people).usernames : []} roles={roles} onRoles={setRoles} view={view} onView={setView} hideTitles={hideTitles} onHideTitles={setHideTitles} /> : null}
        </>
      ) : (
        <p class="text-sm text-fg-muted">{t('lists.settings.notOwner', { owner: list?.organizer ?? '' })}</p>
      )}
      {mine.length ? (
        <Select
          label={t('lists.settings.group')}
          value={group}
          onChange={setGroup}
          options={[{ value: '', label: t('lists.settings.noGroup') }, ...mine.map((entry) => ({ value: entry.id, label: entry.name }))]}
        />
      ) : null}
      {list && !owner && list.notes ? <p class="lists-notes">{list.notes}</p> : null}
      {list ? <Meetings scope={{ kind: 'list', id: list.id }} canSchedule={list.canEdit} title={list.title} /> : null}
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="lists-form-actions">
        <Button variant="ghost" onClick={onClose}>
          {t('lists.cancel')}
        </Button>
        <Button variant="primary" type="button" onClick={save}>
          {list ? t('lists.save') : t('lists.new.create')}
        </Button>
      </div>
    </form>
  );
}

const ROLE_CHOICES: readonly Exclude<ListRole, 'owner'>[] = ['editor', 'commenter', 'viewer'];

/** Titles shown in calendars again: this device sends each task's words for them (the server can't read them). */
function titlesBack(listId: string, patch: ListPatch): void {
  if (patch.hideCalendarTitles === false) void resendCalendarTitles(listId);
}

/** What changed of the Planner settings (a new list: only its view). */
function plannerPatch(list: ListRecord | null, next: { readonly roles: Readonly<Record<string, ListRole>>; readonly view: ListView; readonly hideTitles: boolean }): ListPatch {
  const patch: { -readonly [K in keyof ListPatch]: ListPatch[K] } = {};
  if (next.view !== (list?.view ?? 'outline')) patch.view = next.view;
  if (!list) return patch;
  if (rolesChanged(list.roles ?? {}, next.roles)) patch.roles = next.roles;
  if (next.hideTitles !== (list.hideCalendarTitles ?? false)) patch.hideCalendarTitles = next.hideTitles;
  return patch;
}

function rolesChanged(before: Readonly<Record<string, ListRole>>, after: Readonly<Record<string, ListRole>>): boolean {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].some((name) => (before[name] ?? 'editor') !== (after[name] ?? 'editor'));
}

interface PlannerSettingsProps {
  readonly list: ListRecord | null;
  /** The people added one by one (the chats' people keep their access as it is). */
  readonly people: readonly string[];
  readonly roles: Readonly<Record<string, ListRole>>;
  readonly onRoles: (roles: Readonly<Record<string, ListRole>>) => void;
  readonly view: ListView;
  readonly onView: (view: ListView) => void;
  readonly hideTitles: boolean;
  readonly onHideTitles: (on: boolean) => void;
}

/** The owner's Planner settings: what each person may do, the view it opens in, and calendar titles. */
function PlannerSettings({ list, people, roles, onRoles, view, onView, hideTitles, onHideTitles }: Readonly<PlannerSettingsProps>) {
  const named = [...new Set([...people, ...(list?.participants ?? [])])].filter((name) => name && name !== list?.organizer);
  const sealed = list !== null && isSealedList(list.id);
  return (
    <fieldset class="lists-planner-settings">
      <legend class="lists-section-title">{t('lists.roles.title')}</legend>
      {list && named.length ? (
        <ul class="lists-roles" aria-label={t('lists.roles.title')}>
          {named.map((name) => (
            <li key={name} class="lists-role-row">
              <span class="lists-role-name">{name}</span>
              <Select
                label={t('lists.roles.of', { name })}
                hideLabel
                size="sm"
                value={roles[name] ?? 'editor'}
                options={ROLE_CHOICES.map((role) => ({ value: role, label: t(`lists.roles.${role}`), description: t(`lists.roles.${role}Hint`) }))}
                onChange={(role) => onRoles({ ...roles, [name]: role })}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p class="text-sm text-fg-muted">{t(list ? 'lists.roles.nobody' : 'lists.roles.later')}</p>
      )}
      <p class="text-xs text-fg-muted">{t('lists.roles.hint')}</p>
      <Select label={t('lists.view.default')} hint={t('lists.view.defaultHint')} size="sm" value={view} options={VIEWS.map((entry) => ({ value: entry, label: t(`lists.view.${entry}`) }))} onChange={onView} />
      {sealed ? <Check label={t('lists.settings.hideTitles')} description={t('lists.settings.hideTitlesHint')} checked={hideTitles} onChange={onHideTitles} variant="switch" /> : null}
    </fieldset>
  );
}

type ChatsUpdate = (update: (rows: readonly ListChat[]) => readonly ListChat[]) => void;

interface SharedWithProps {
  /** null: a new list (no chats yet). */
  readonly listId: string | null;
  readonly chats: readonly ListChat[];
  readonly onChats: ChatsUpdate;
  readonly people: PeopleValue;
  readonly onPeople: (people: PeopleValue) => void;
  readonly me: string;
}

/** A private list's people: the chats it's shared in, then the people and groups added here. */
function SharedWith({ listId, chats, onChats, people, onPeople, me }: Readonly<SharedWithProps>) {
  const viaChats = listId !== null && chats.length > 0;
  return (
    <>
      {viaChats ? <ChatRows listId={listId} chats={chats} update={onChats} /> : null}
      <PeopleField
        label={viaChats ? t('lists.settings.peopleOwn') : t('lists.settings.people')}
        hint={t('lists.settings.peopleHint')}
        placeholder={t('lists.people.placeholder')}
        me={me}
        value={people}
        onChange={onPeople}
      />
    </>
  );
}

/** The chats a list is shared in, one row each, above the people invited one by one. */
function ChatRows({ listId, chats, update }: Readonly<{ listId: string; chats: readonly ListChat[]; update: ChatsUpdate }>) {
  const id = useId();
  return (
    <section class="lists-chats" aria-labelledby={id}>
      <p id={id} class="lists-chats-label">
        {t('lists.chats.label')}
      </p>
      <ul class="lists-chats-rows">
        {chats.map((chat) => (
          <ChatRow key={chat.conversationId} listId={listId} chat={chat} update={update} />
        ))}
      </ul>
      <p class="lists-chats-hint">{t('lists.chats.hint')}</p>
    </section>
  );
}

/**
 * One chat: its name and size, "Include people who join later" for a group,
 * and × to take its access away. Both act at once (not on Save); the switch
 * shows its new state straight away and goes back if the server refuses.
 * A chat the viewer isn't in is only counted.
 */
function ChatRow({ listId, chat, update }: Readonly<{ listId: string; chat: ListChat; update: ChatsUpdate }>) {
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState(false);
  const icon = chat.kind === 'group' ? 'users' : 'message';
  if (!chat.mine) {
    return (
      <li class="lists-chat" data-mine="false">
        <Icon name={icon} size={18} />
        <span class="lists-chat-text">
          <span class="lists-chat-title">{t('lists.chats.notIn', { count: chat.members || chat.people.length })}</span>
        </span>
      </li>
    );
  }
  const name = chatName(chat.conversationId, chat.title, chat.sealedTitle) || t('lists.chat.untitled');
  const replace = (patch: Partial<ListChat>) => update((rows) => rows.map((row) => (row.conversationId === chat.conversationId ? { ...row, ...patch } : row)));
  const setFollow = (follow: boolean) => {
    const before = chat.follow;
    replace({ follow });
    setBusy(true);
    void setChatFollow(chat.conversationId, listId, follow).then(
      () => setBusy(false),
      () => {
        replace({ follow: before });
        setBusy(false);
        toast({ message: t('lists.chats.failed'), tone: 'error' });
      },
    );
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: t('lists.chats.removeTitle', { name }),
      body: t('lists.chats.removeBody'),
      confirmLabel: t('lists.chats.removeConfirm'),
      danger: true,
    });
    if (!ok) return;
    setRemoving(true);
    try {
      await removeChat(chat.conversationId, listId);
    } catch {
      setRemoving(false);
      toast({ message: t('lists.chats.failed'), tone: 'error' });
      return;
    }
    update((rows) => rows.filter((row) => row.conversationId !== chat.conversationId));
    toast({ message: t('lists.chats.removed', { name }), tone: 'success' });
  };
  return (
    <li class="lists-chat">
      <Icon name={icon} size={18} />
      <span class="lists-chat-text">
        <span class="lists-chat-title">{name}</span>
        <span class="lists-chat-sub">{chat.kind === 'group' ? t('lists.chats.group', { count: chat.members }) : t('lists.chats.dm')}</span>
      </span>
      {chat.canChange ? <IconButton icon="x" label={t('lists.chats.remove', { name })} size="sm" variant="ghost" busy={removing} onClick={() => void remove()} /> : null}
      {chat.kind === 'group' && chat.canChange ? (
        <Check
          class="lists-chat-follow"
          variant="switch"
          size="sm"
          label={t('lists.chats.follow')}
          description={t('lists.chats.followHint')}
          checked={chat.follow}
          disabled={busy}
          onChange={setFollow}
        />
      ) : null}
    </li>
  );
}
