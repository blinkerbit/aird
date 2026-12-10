// Make a tag, or change one of yours: its name, colour and the people on it.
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
import { navigate, t } from '@shell';
import type { MyTag, TagChange } from '../data/api';
import { createTag, updateTag } from '../data/api';
import { accountsProvider, personHit } from '../data/people';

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

function errorText(error: unknown, name: string): string {
  const failure = typeof error === 'object' && error !== null ? (error as { code?: unknown; message?: unknown }) : {};
  if (failure.code === 'conflict') return t('tags.error.taken', { name });
  if (failure.code === 'not_found') return t('tags.error.gone');
  if (failure.code === 'bad_request' && failure.message === 'people') return t('tags.error.people');
  if (failure.code === 'bad_request' && failure.message === 'name') return t('tags.error.name');
  return t('tags.error.save');
}

/** What changed: only those fields are sent. */
function changes(tag: MyTag | null, name: string, color: TagColor | null, people: readonly string[]): TagChange {
  if (!tag) return { name, ...(color ? { color } : {}), ...(people.length ? { people } : {}) };
  const samePeople = people.length === tag.people.length && people.every((person) => tag.people.includes(person));
  return {
    ...(name === tag.name ? {} : { name }),
    ...(color && color !== tag.color ? { color } : {}),
    ...(samePeople ? {} : { people }),
  };
}

function TagForm({ tag, name: initialName = '', taken, onClose, onSaved }: Readonly<TagDialogProps>) {
  const [name, setName] = useState(tag?.name ?? initialName);
  // A new tag without a chosen colour gets one the server picks (one you don't use yet).
  const [color, setColor] = useState<TagColor | null>(tag?.color ?? null);
  const [people, setPeople] = useState<readonly SearchHit[]>(() => (tag?.people ?? []).map((person) => personHit(person)));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const usernames = people.map((hit) => hit.ref.id);
  // One array for as long as the people stay the same: a new one restarts the Picker's search.
  const providers = useMemo(() => [accountsProvider(() => people.map((hit) => hit.ref.id))], [people]);

  const clean = name.split(/\s+/).filter(Boolean).join(' ');
  const clash = taken.some((other) => other.toLocaleLowerCase() === clean.toLocaleLowerCase() && other !== tag?.name);

  const save = async (event: Event) => {
    event.preventDefault();
    if (!clean || clean.length > NAME_MAX) return setError(t('tags.error.name'));
    if (clash) return setError(t('tags.error.taken', { name: clean }));
    const change = changes(tag, clean, color, usernames);
    if (tag && !Object.keys(change).length) return onClose();
    setSaving(true);
    setError(null);
    try {
      const saved = tag ? await updateTag(tag.id, change) : await createTag({ ...change, name: clean });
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
      <Picker label={t('tags.dialog.people')} hint={t('tags.dialog.peopleHint')} placeholder={t('tags.dialog.peoplePlaceholder')} providers={providers} multiple minChars={2} value={people} onChange={setPeople} />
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
