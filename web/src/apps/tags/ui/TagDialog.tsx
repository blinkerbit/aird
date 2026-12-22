// Make a tag, or change one of yours: its name, colour and the people on it.
// People can be groups you're in (@@Family · 5 people): picking one asks
// whether everyone in it is on the tag now and later, or just the people in it
// now. With a group on the tag, some people can be left out (exceptions).
import { useMemo, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import type { TagColor } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Picker } from '@kit/picker';
import { toast } from '@kit/toast';
import { TAG_COLORS } from '@kit/tokens';
import { navigate, t, useMe } from '@shell';
import type { MyTag, TagChange } from '../data/api';
import { createTag, getGroup, updateTag } from '../data/api';
import { accountsProvider, groupHit, groupSize, groupsProvider, isGroupHit, personHit } from '../data/people';

export const NAME_MAX = 64;

export interface TagDialogProps {
  readonly open: boolean;
  /** null makes a new tag. */
  readonly tag: MyTag | null;
  /** For a new tag: the name to start with. */
  readonly name?: string;
  /** Names of your other tags, to say a name is taken before asking the server. */
  readonly taken: readonly string[];
  readonly onClose: () => void;
  /** Told with the saved tag. */
  readonly onSaved: (tag: MyTag) => void;
}

export function TagDialog(props: Readonly<TagDialogProps>) {
  const { open, tag, onClose } = props;
  return (
    <Dialog open={open} onClose={onClose} title={tag ? t('tags.dialog.edit') : t('tags.dialog.new')} size="sm" variant="sheet" dismissable={false}>
      {open ? <TagForm key={tag?.id ?? 'new'} {...props} /> : null}
    </Dialog>
  );
}

const DETAILS = new Set(['people', 'name', 'groups', 'loop', 'depth', 'except']);

function errorText(error: unknown, name: string): string {
  const failure = typeof error === 'object' && error !== null ? (error as { code?: unknown; message?: unknown; reason?: unknown }) : {};
  // End to end: the name has to be sealed here, and this device can't yet (or its space isn't ready).
  if (failure.reason === 'plain_rejected') return t('tags.e2e.needKeys');
  if (failure.reason === 'not_e2e') return t('tags.e2e.notReady');
  if (failure.code === 'conflict') return t('tags.error.taken', { name });
  if (failure.code === 'not_found') return t('tags.error.gone');
  if (failure.code === 'bad_request' && typeof failure.message === 'string' && DETAILS.has(failure.message)) return t(`tags.error.${failure.message}`);
  return t('tags.error.save');
}

const same = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((item) => right.includes(item));

/** The fields a new tag is made with. */
function fresh(name: string, color: TagColor | null, people: readonly string[], groups: readonly string[], except: readonly string[]): TagChange {
  return { name, ...(color ? { color } : {}), ...(people.length ? { people } : {}), ...(groups.length ? { groups } : {}), ...(except.length ? { except } : {}) };
}

/** What changed: only those fields are sent. */
export function changes(tag: MyTag | null, name: string, color: TagColor | null, people: readonly string[], groups: readonly string[] = [], except: readonly string[] = []): TagChange {
  // Exceptions only mean something next to a group.
  const kept = groups.length ? except : [];
  if (!tag) return fresh(name, color, people, groups, kept);
  const recolor = color !== null && color !== tag.color;
  return {
    ...(name === tag.name ? {} : { name }),
    ...(recolor ? { color } : {}),
    ...(same(people, tag.people) ? {} : { people }),
    ...(same(groups, (tag.groups ?? []).map((group) => group.id)) ? {} : { groups }),
    ...(same(kept, tag.except ?? []) ? {} : { except: kept }),
  };
}

/** A group just picked: everyone in it now and later, or the people in it now. */
function GroupChoice({ hit, busy, onGroup, onPeople }: Readonly<{ hit: SearchHit; busy: boolean; onGroup: () => void; onPeople: () => void }>) {
  const name = hit.ref.title ?? hit.title;
  return (
    <div class="tags-choice" role="group" aria-label={t('tags.groups.choose', { name })}>
      <p class="tags-choice-text">{t('tags.groups.choose', { name })}</p>
      <div class="tags-choice-actions">
        <Button size="sm" variant="secondary" icon="users" onClick={onGroup}>
          {t('tags.groups.everyone', { name })}
        </Button>
        <Button size="sm" variant="ghost" icon="user" busy={busy} onClick={onPeople}>
          {t('tags.groups.justNow', { count: Math.max(0, groupSize(hit) - 1) })}
        </Button>
      </div>
    </div>
  );
}

function TagForm({ tag, name: initialName = '', taken, onClose, onSaved }: Readonly<TagDialogProps>) {
  const me = useMe()?.user.username ?? '';
  const [name, setName] = useState(tag?.name ?? initialName);
  // A new tag without a chosen colour gets one the server picks (one you don't use yet).
  const [color, setColor] = useState<TagColor | null>(tag?.color ?? null);
  const [people, setPeople] = useState<readonly SearchHit[]>(() => [...(tag?.people ?? []).map((person) => personHit(person)), ...(tag?.groups ?? []).map((group) => groupHit(group))]);
  const [except, setExcept] = useState<readonly SearchHit[]>(() => (tag?.except ?? []).map((person) => personHit(person)));
  // Groups picked in this dialog that still wait for "everyone" or "just these people".
  const [asking, setAsking] = useState<readonly string[]>([]);
  const [expanding, setExpanding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const usernames = people.filter((hit) => !isGroupHit(hit)).map((hit) => hit.ref.id);
  const groupIds = people.filter(isGroupHit).map((hit) => hit.ref.id);
  // One array for as long as the people stay the same: a new one restarts the Picker's search.
  const providers = useMemo(
    () => [accountsProvider(() => people.map((hit) => hit.ref.id)), groupsProvider(() => [...people.map((hit) => hit.ref.id), ...(tag ? [`tag:${tag.id}`] : [])])],
    [people],
  );
  const exceptProviders = useMemo(() => [accountsProvider(() => except.map((hit) => hit.ref.id))], [except]);

  const clean = name.split(/\s+/).filter(Boolean).join(' ');
  const clash = taken.some((other) => other.toLocaleLowerCase() === clean.toLocaleLowerCase() && other !== tag?.name);
  const pending = people.find((hit) => asking.includes(hit.ref.id));

  const pickPeople = (next: readonly SearchHit[]) => {
    const before = new Set(people.map((hit) => hit.ref.id));
    const added = next.filter((hit) => isGroupHit(hit) && !before.has(hit.ref.id)).map((hit) => hit.ref.id);
    setAsking((list) => [...list.filter((id) => next.some((hit) => hit.ref.id === id)), ...added]);
    setPeople(next);
  };
  const keepGroup = (id: string) => setAsking((list) => list.filter((item) => item !== id));
  const justThesePeople = async (hit: SearchHit) => {
    setExpanding(true);
    try {
      const group = await getGroup(hit.ref.id);
      const names = (group.people ?? []).filter((person) => person !== me);
      setPeople((list) => {
        const have = new Set(list.map((item) => item.ref.id));
        return [...list.filter((item) => item.ref.id !== hit.ref.id), ...names.filter((person) => !have.has(person)).map((person) => personHit(person))];
      });
      keepGroup(hit.ref.id);
    } catch {
      toast({ message: t('tags.groups.expandFailed'), tone: 'error' });
    } finally {
      setExpanding(false);
    }
  };

  const save = async (event: Event) => {
    event.preventDefault();
    if (!clean || clean.length > NAME_MAX) return setError(t('tags.error.name'));
    if (clash) return setError(t('tags.error.taken', { name: clean }));
    const change = changes(tag, clean, color, usernames, groupIds, except.map((hit) => hit.ref.id));
    if (tag && !Object.keys(change).length) return onClose();
    setSaving(true);
    setError(null);
    try {
      const saved = tag ? await updateTag(tag.id, change, tag) : await createTag({ ...change, name: clean });
      onSaved(saved);
      onClose();
      if (tag) return toast({ message: t('tags.saved', { name: saved.name }) });
      toast({ message: t('tags.created', { name: saved.name }) });
      navigate(`/tags?tag=${saved.id}`);
    } catch (failure) {
      setError(errorText(failure, clean));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="tags-form" onSubmit={(event) => void save(event)} noValidate>
      <TextField label={t('tags.dialog.name')} value={name} onValue={setName} maxLength={NAME_MAX} required autoFocus {...(clash ? { error: t('tags.error.taken', { name: clean }) } : {})} />
      <fieldset class="tags-colors">
        <legend class="kit-field-label">{t('tags.dialog.color')}</legend>
        <div class="tags-swatches">
          {TAG_COLORS.map((tone) => (
            <Chip key={tone} size="sm" color={tone} label={t(`tags.color.${tone}`)} selected={tone === color} onClick={() => setColor(tone)} />
          ))}
        </div>
      </fieldset>
      <Picker label={t('tags.dialog.people')} hint={t('tags.dialog.peopleHint')} placeholder={t('tags.dialog.peoplePlaceholder')} providers={providers} multiple minChars={2} value={people} onChange={pickPeople} />
      {pending ? <GroupChoice hit={pending} busy={expanding} onGroup={() => keepGroup(pending.ref.id)} onPeople={() => void justThesePeople(pending)} /> : null}
      {groupIds.length ? (
        <Picker label={t('tags.dialog.except')} hint={t('tags.dialog.exceptHint')} placeholder={t('tags.dialog.peoplePlaceholder')} providers={exceptProviders} multiple minChars={2} value={except} onChange={setExcept} />
      ) : null}
      {error ? (
        <p class="text-sm text-fg-error" role="alert">
          {error}
        </p>
      ) : null}
      <div class="tags-form-actions">
        <Button variant="ghost" onClick={onClose}>
          {t('tags.dialog.cancel')}
        </Button>
        <Button variant="primary" type="submit" busy={saving}>
          {tag ? t('tags.dialog.save') : t('tags.dialog.create')}
        </Button>
      </div>
    </form>
  );
}
