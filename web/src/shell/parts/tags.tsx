// Aird's user tags (/api/user-tags): a person's own labels, put on files,
// lists, notes and meetings, and shared with other people as access groups.
// One field chooses them everywhere: it offers the person's tags as they type,
// makes the new ones on save, and never clears what is there when the tags
// couldn't be read.
//
//   import { useUserTags, UserTagField } from '@shell/parts/tags';
//   const tags = useUserTags(item.tagIds ?? []);
//   <UserTagField tags={tags} hint={t('files.tagsHint')} onChange={markDirty} />
//   … on save: if (tags.send) body.tag_ids = await tags.ids();
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import { getEngine, isEngineError } from '@engine';
import { Picker } from '@kit/picker';
import { t } from '@lib/i18n';

export interface UserTag {
  readonly id: number;
  readonly name: string;
}

/** The longest tag name the server takes. */
export const TAG_MAX = 64;
const NEW_TAG = 'new:';

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const toTag = (raw: Raw): UserTag => ({ id: Number(raw['id']), name: typeof raw['name'] === 'string' ? raw['name'] : '' });
const validTag = (tag: UserTag | null): tag is UserTag => tag !== null && Number.isInteger(tag.id) && tag.id > 0 && tag.name !== '';

/** This person's own tags. */
export async function myTags(signal?: AbortSignal): Promise<UserTag[]> {
  const reply = await getEngine().http.get<unknown>('/api/user-tags', signal ? { signal } : {});
  const tags = isRaw(reply) && Array.isArray(reply['tags']) ? (reply['tags'] as unknown[]).filter(isRaw) : [];
  return tags.map(toTag).filter(validTag);
}

/** A tag that could not be made (the name is too long, or the server refused). */
export class TagError extends Error {
  constructor(readonly tag: string) {
    super(`Could not create the tag ${tag}`);
    this.name = 'TagError';
  }
}

/** A new private tag; when one by that name exists already, that one. */
export async function ensureTag(name: string): Promise<UserTag> {
  let created: UserTag | null = null;
  try {
    const reply = await getEngine().http.post<unknown>('/api/user-tags', { name, access: 'none' });
    created = isRaw(reply) ? toTag(reply) : null;
  } catch (error) {
    if (isEngineError(error, 'bad_request')) throw new TagError(name);
    // 409: it exists already; look it up below.
    if (!isEngineError(error, 'conflict')) throw error;
  }
  if (validTag(created)) return created;
  const wanted = name.toLowerCase();
  const found = (await myTags()).find((tag) => tag.name.toLowerCase() === wanted) ?? null;
  if (!validTag(found)) throw new TagError(name);
  return found;
}

export function tagHit(tag: UserTag): SearchHit {
  return { ref: { kind: 'tags.tag', id: String(tag.id) }, title: tag.name, icon: 'tag' };
}

function newTagHit(name: string): SearchHit {
  return { ref: { kind: 'tags.tag', id: `${NEW_TAG}${name}` }, title: name, subtitle: t('core.tags.new'), icon: 'plus' };
}

function tagsProvider(tags: Promise<readonly UserTag[]>): SearchProvider {
  return {
    id: 'shell.user-tags',
    section: 'shell',
    label: 'core.tags.label',
    search: async (_query, text, { limit }) => {
      const needle = text.trim().toLowerCase();
      return (await tags)
        .filter((tag) => tag.name.toLowerCase().includes(needle))
        .slice(0, limit)
        .map(tagHit);
    },
  };
}

export interface UserTags {
  /** The chosen tags, as the picker shows them. */
  readonly value: readonly SearchHit[];
  readonly providers: readonly SearchProvider[];
  /** The person's tags couldn't be read (new ones can still be typed). */
  readonly failed: boolean;
  /** Whether to save the tags: not when they couldn't be read and nothing changed (saving would clear them). */
  readonly send: boolean;
  readonly change: (value: readonly SearchHit[]) => void;
  /** A "new tag" choice for typed text that names no existing tag. */
  readonly freeEntry: (text: string) => SearchHit | null;
  /** The chosen tags' ids, making the new ones first. Throws TagError for a name the server refuses. */
  readonly ids: () => Promise<number[]>;
}

/** The state of a tag field that starts with the tags `initial` names. */
export function useUserTags(initial: readonly number[]): UserTags {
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
    ids: async () => {
      const ids = await Promise.all(
        value.map(async (hit) => (hit.ref.id.startsWith(NEW_TAG) ? (await ensureTag(hit.ref.id.slice(NEW_TAG.length))).id : Number(hit.ref.id))),
      );
      return [...new Set(ids)];
    },
  };
}

export interface UserTagFieldProps {
  readonly tags: UserTags;
  /** Default "Tags". */
  readonly label?: string;
  readonly hint?: string;
  /** Default "Add tags". */
  readonly placeholder?: string;
  /** Told after each change (a form marking itself edited). */
  readonly onChange?: (value: readonly SearchHit[]) => void;
}

export function UserTagField({ tags, label, hint, placeholder, onChange }: Readonly<UserTagFieldProps>) {
  return (
    <Picker
      label={label ?? t('core.tags.label')}
      hint={hint}
      placeholder={placeholder ?? t('core.tags.placeholder')}
      providers={tags.providers}
      multiple
      minChars={0}
      value={tags.value}
      onChange={(next) => {
        tags.change(next);
        onChange?.(next);
      }}
      freeEntry={tags.freeEntry}
      error={tags.failed ? t('core.tags.failed') : null}
    />
  );
}
