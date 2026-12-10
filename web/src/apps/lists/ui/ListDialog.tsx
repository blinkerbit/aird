// A new list, or an existing list's settings: name, description, kind, who can
// open it, whether others may edit or pass it on, its group and tags. People
// it is shared with see only the group (theirs) and the list's details.
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup, Select, TextArea, TextField } from '@kit/field';
import { Picker } from '@kit/picker';
import { navigate, t } from '@shell';
import { UserTagField, useUserTags } from '@shell/parts/tags';
import type { GroupRecord, ListRecord } from '../data/model';
import { accountsProvider, personHit } from '../data/people';
import type { ListPatch } from '../data/store';
import { createList, refusal, updateList } from '../data/store';
import { Meetings } from './Meetings';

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
  const [people, setPeople] = useState<readonly SearchHit[]>(() => (list?.participants ?? []).map((name) => personHit(name)));
  const [readOnly, setReadOnly] = useState(list?.readOnly ?? false);
  const [forward, setForward] = useState(list?.allowForward ?? false);
  const [group, setGroup] = useState(list ? list.groupId ?? '' : groupId ?? '');
  const [error, setError] = useState<string | null>(null);
  const tags = useUserTags(list?.tagIds ?? []);
  // One array for as long as the people stay the same: a new one restarts the Picker's search.
  const providers = useMemo(() => [accountsProvider(() => [me, ...people.map((hit) => hit.ref.id)])], [me, people]);
  const mine = groups.filter((entry) => entry.mine);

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
      patch.participants = visibility === 'private' ? people.map((hit) => hit.ref.id) : [];
      patch.readOnly = readOnly;
      patch.allowForward = forward;
      if (tags.send) patch.tagIds = await tags.ids();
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
          {visibility === 'private' ? (
            <Picker label={t('lists.settings.people')} hint={t('lists.settings.peopleHint')} placeholder={t('lists.people.placeholder')} providers={providers} multiple minChars={2} value={people} onChange={setPeople} />
          ) : null}
          <Check label={t('lists.settings.readOnly')} description={t('lists.settings.readOnlyHint')} checked={readOnly} onChange={setReadOnly} variant="switch" />
          <Check label={t('lists.settings.forward')} description={t('lists.settings.forwardHint')} checked={forward} onChange={setForward} variant="switch" />
          <UserTagField tags={tags} hint={t('lists.settings.tagsHint')} />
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
