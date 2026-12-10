// New and edit meeting: title, short name (//name in chat), who can open the
// link, the people invited when it is private, and the organiser's tags.
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { Button } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { RadioGroup, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Picker } from '@kit/picker';
import { t } from '@shell';
import type { Meeting, MeetingDetail, MeetingDraft, UserTag, Visibility } from '../data/api';
import { createMeeting, ensureTag, myTags, searchPeople, updateMeeting } from '../data/api';
import { cleanSlug, suggestSlug } from '../data/format';
import { errorReason } from './errors';

const NEW_TAG = 'new:';
const TAG_MAX = 64;

export function personHit(username: string, name = ''): SearchHit {
  return { ref: { kind: 'person', id: username }, title: name || username, icon: 'user', ...(name && name !== username ? { subtitle: username } : {}) };
}

function tagHit(tag: UserTag): SearchHit {
  return { ref: { kind: 'tags.tag', id: String(tag.id) }, title: tag.name, icon: 'tag' };
}

function newTagHit(name: string): SearchHit {
  return { ref: { kind: 'tags.tag', id: `${NEW_TAG}${name}` }, title: name, subtitle: t('meet.dialog.newTag'), icon: 'plus' };
}

function peopleProvider(me: string): SearchProvider {
  return {
    id: 'meet.people',
    section: 'meet',
    label: 'meet.dialog.people',
    search: async (_query, text, { limit, signal }) => {
      const found = await searchPeople(text.trim(), signal);
      return found
        .filter((person) => person.username !== me)
        .slice(0, limit)
        .map((person) => personHit(person.username, person.name));
    },
  };
}

function tagsProvider(tags: Promise<readonly UserTag[]>): SearchProvider {
  return {
    id: 'meet.tags',
    section: 'meet',
    label: 'meet.dialog.tags',
    search: async (_query, text, { limit }) => {
      const needle = text.trim().toLowerCase();
      return (await tags)
        .filter((tag) => tag.name.toLowerCase().includes(needle))
        .slice(0, limit)
        .map(tagHit);
    },
  };
}

/** Tag ids for the chosen tags, creating the new ones first. */
async function tagIds(value: readonly SearchHit[]): Promise<number[]> {
  const ids = await Promise.all(
    value.map(async (hit) => (hit.ref.id.startsWith(NEW_TAG) ? (await ensureTag(hit.ref.id.slice(NEW_TAG.length))).id : Number(hit.ref.id))),
  );
  return [...new Set(ids)];
}

interface TagField {
  readonly value: readonly SearchHit[];
  readonly providers: readonly SearchProvider[];
  readonly failed: boolean;
  /** Whether to send tag_ids: never when the tags couldn't be read and nothing was changed (it would clear them). */
  readonly send: boolean;
  readonly change: (value: readonly SearchHit[]) => void;
  readonly freeEntry: (text: string) => SearchHit | null;
}

function useTagField(initial: readonly number[]): TagField {
  const [all] = useState(() => {
    const load = myTags();
    void load.catch(() => undefined); // the field shows the failure; so does the picker
    return load;
  });
  const [known, setKnown] = useState<readonly UserTag[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [value, setValue] = useState<readonly SearchHit[]>([]);
  const touched = useRef(false);
  useEffect(() => {
    let live = true;
    all.then(
      (tags) => {
        if (!live) return;
        setKnown(tags);
        if (!touched.current) setValue(initial.flatMap((id) => tags.filter((tag) => tag.id === id).map(tagHit)));
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [all]);
  const providers = useMemo(() => [tagsProvider(all)], [all]);
  return {
    value,
    providers,
    failed,
    send: known !== null || touched.current,
    change: (next) => {
      touched.current = true;
      setValue(next);
    },
    freeEntry: (text) => {
      const name = text.trim();
      if (!name || name.length > TAG_MAX) return null;
      const wanted = name.toLowerCase();
      return known?.some((tag) => tag.name.toLowerCase() === wanted) ? null : newTagHit(name);
    },
  };
}

/** The short name a new meeting gets from its title until the person types one. */
function autoSlug(title: string): string {
  return title.trim() ? suggestSlug(title) : '';
}

interface Form {
  readonly title: string;
  readonly slug: string;
  readonly visibility: Visibility;
  readonly people: readonly SearchHit[];
  readonly tagIds: readonly number[] | undefined;
}

function newDraft(form: Form): MeetingDraft {
  const slug = cleanSlug(form.slug);
  return {
    title: form.title,
    visibility: form.visibility,
    participants: form.visibility === 'private' ? form.people.map((hit) => hit.ref.id) : [],
    ...(slug ? { slug } : {}),
    ...(form.tagIds ? { tagIds: form.tagIds } : {}),
  };
}

/** Changes for an existing meeting. The short name goes only when it changed: sending it again keeps the link, a new one moves it. */
function patchFor(existing: MeetingDetail, form: Form): Partial<MeetingDraft> {
  const draft = newDraft({ ...form, slug: '' });
  const wanted = cleanSlug(form.slug);
  return wanted === existing.slug ? draft : { ...draft, slug: wanted };
}

export interface MeetDialogProps {
  readonly open: boolean;
  /** Null for a new meeting. */
  readonly existing: MeetingDetail | null;
  readonly me: string;
  readonly onClose: () => void;
  readonly onSaved: (meeting: Meeting) => void;
}

export function MeetDialog({ open, existing, me, onClose, onSaved }: Readonly<MeetDialogProps>) {
  const formId = useId();
  const titleInput = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(existing?.title ?? '');
  const [slug, setSlug] = useState(existing?.slug ?? '');
  const [slugTyped, setSlugTyped] = useState(existing !== null);
  const [visibility, setVisibility] = useState<Visibility>(existing?.visibility ?? 'public');
  const [people, setPeople] = useState<readonly SearchHit[]>(() =>
    (existing?.participants ?? []).filter((name) => name !== existing?.organizer).map((name) => personHit(name)),
  );
  const tags = useTagField(existing?.tagIds ?? []);
  const [dirty, setDirty] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const peopleProviders = useMemo(() => [peopleProvider(me)], [me]);
  const shownSlug = slugTyped ? slug : autoSlug(title);
  const changed = <T,>(set: (value: T) => void) => (value: T) => {
    setDirty(true);
    set(value);
  };

  const save = async () => {
    const clean = title.trim();
    if (!clean) {
      setTitleError(t('meet.dialog.titleRequired'));
      titleInput.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const form: Form = { title: clean, slug: shownSlug, visibility, people, tagIds: tags.send ? await tagIds(tags.value) : undefined };
      onSaved(existing ? await updateMeeting(existing.id, patchFor(existing, form)) : await createMeeting(newDraft(form)));
    } catch (failure) {
      setError(t(existing ? 'meet.dialog.saveFailed' : 'meet.dialog.createFailed', { reason: errorReason(failure) }));
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (saving) return;
    if (!dirty) {
      onClose();
      return;
    }
    void confirmDialog({
      title: t(existing ? 'meet.dialog.discardEdit' : 'meet.dialog.discardNew'),
      confirmLabel: t('meet.dialog.discard'),
      cancelLabel: t('meet.dialog.keepEditing'),
      danger: true,
    }).then((ok) => {
      if (ok) onClose();
    });
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={t(existing ? 'meet.dialog.editTitle' : 'meet.dialog.newTitle')}
      variant="sheet"
      dismissable={!dirty && !saving}
      initialFocus="[data-meet-title]"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={saving}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} busy={saving} icon={existing ? 'check' : 'plus'}>
            {t(existing ? 'meet.dialog.save' : 'meet.dialog.create')}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        class="meet-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving) void save();
        }}
      >
        <TextField
          ref={titleInput}
          data-meet-title=""
          label={t('meet.dialog.title')}
          required
          maxLength={200}
          placeholder={t('meet.dialog.titlePlaceholder')}
          value={title}
          error={titleError}
          onValue={changed((value: string) => {
            setTitle(value);
            if (value.trim()) setTitleError(null);
          })}
        />
        <TextField
          label={t('meet.dialog.slug')}
          hint={t('meet.dialog.slugHint')}
          placeholder={suggestSlug(t('meet.dialog.slugExample'))}
          autoComplete="off"
          spellcheck={false}
          maxLength={40}
          value={shownSlug}
          onValue={changed((value: string) => {
            setSlugTyped(true);
            setSlug(value);
          })}
          onBlur={() => {
            if (slugTyped) setSlug(cleanSlug(slug));
          }}
        />
        <RadioGroup<Visibility>
          label={t('meet.dialog.visibility')}
          value={visibility}
          onChange={changed(setVisibility)}
          options={[
            { value: 'public', label: t('meet.dialog.public'), description: t('meet.dialog.publicHint') },
            { value: 'private', label: t('meet.dialog.private'), description: t('meet.dialog.privateHint') },
          ]}
        />
        {visibility === 'private' ? (
          <Picker
            label={t('meet.dialog.people')}
            hint={t('meet.dialog.peopleHint')}
            placeholder={t('meet.dialog.peoplePlaceholder')}
            providers={peopleProviders}
            multiple
            minChars={2}
            value={people}
            onChange={changed(setPeople)}
          />
        ) : null}
        <Picker
          label={t('meet.dialog.tags')}
          hint={t('meet.dialog.tagsHint')}
          placeholder={t('meet.dialog.tagsPlaceholder')}
          providers={tags.providers}
          multiple
          minChars={0}
          value={tags.value}
          onChange={changed(tags.change)}
          freeEntry={tags.freeEntry}
          error={tags.failed ? t('meet.dialog.tagsFailed') : null}
        />
        <p class="meet-form-note">
          <Icon name="clock" size={16} />
          <span>{t('meet.dialog.ttl')}</span>
        </p>
        {error ? (
          <p class="meet-form-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
