// Tags on files: the person's own user tags (/api/user-tags), linked to paths.
// A tag on a folder counts for everything inside it, so a file shows its own
// tags and the ones it gets from the folders it is in.
import { signal } from '@preact/signals';
import type { TagColor } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { parentPath } from '@lib/files';
import { isRaw, list, text, type FileEntry, type Folder } from './types';

export interface FileTag {
  readonly id: number;
  readonly name: string;
  readonly color: TagColor;
  /** Paths it is put on (folders count for what they hold). */
  readonly paths: readonly string[];
}

export interface TagsState {
  readonly status: 'idle' | 'loading' | 'ready' | 'failed';
  readonly tags: readonly FileTag[];
}

export const fileTags = signal<TagsState>({ status: 'idle', tags: [] });

/** The kit's tag colours by hue (Tailwind 500s), for the server's hex colours. */
const HUES: readonly (readonly [TagColor, number])[] = [
  ['red', 0],
  ['orange', 25],
  ['amber', 38],
  ['yellow', 45],
  ['lime', 83],
  ['green', 142],
  ['teal', 173],
  ['cyan', 189],
  ['blue', 217],
  ['indigo', 239],
  ['violet', 258],
  ['purple', 271],
  ['pink', 330],
  ['rose', 350],
];

/** The nearest kit colour for '#6366f1'; 'neutral' for greys and anything unreadable. */
export function tagColor(hex: string): TagColor {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match?.[1]) return 'neutral';
  const value = Number.parseInt(match[1], 16);
  const r = ((value >> 16) & 255) / 255;
  const g = ((value >> 8) & 255) / 255;
  const b = (value & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  if (chroma < 0.12) return 'neutral';
  let hue: number;
  if (max === r) hue = ((g - b) / chroma) % 6;
  else if (max === g) hue = (b - r) / chroma + 2;
  else hue = (r - g) / chroma + 4;
  hue = (hue * 60 + 360) % 360;
  let best: TagColor = 'neutral';
  let distance = Infinity;
  for (const [name, at] of HUES) {
    const apart = Math.min(Math.abs(hue - at), 360 - Math.abs(hue - at));
    if (apart < distance) {
      distance = apart;
      best = name;
    }
  }
  return best;
}

function toTag(raw: Readonly<Record<string, unknown>>): FileTag | null {
  const id = Number(raw['id']);
  const name = text(raw['name']);
  if (!Number.isInteger(id) || id <= 0 || !name) return null;
  return {
    id,
    name,
    color: tagColor(text(raw['color'])),
    paths: list(raw['files']).filter((path): path is string => typeof path === 'string' && path !== ''),
  };
}

let loading: Promise<void> | null = null;
/** A forced read asked for while one was on its way: it runs once that one is done. */
let again: Promise<void> | null = null;

/** Read the person's tags (again when `force`, after any read already on its way, which may predate the change). */
export function loadFileTags(force = false): Promise<void> {
  if (loading) {
    if (!force) return loading;
    again ??= loading.then(() => {
      again = null;
      return loadFileTags(true);
    });
    return again;
  }
  if (!force && fileTags.value.status === 'ready') return Promise.resolve();
  fileTags.value = { ...fileTags.value, status: fileTags.value.status === 'ready' ? 'ready' : 'loading' };
  loading = getEngine()
    .http.get<unknown>('/api/user-tags')
    .then(
      (reply) => {
        const tags = list(isRaw(reply) ? reply['tags'] : null)
          .filter(isRaw)
          .map(toTag)
          .filter((tag): tag is FileTag => tag !== null);
        fileTags.value = { status: 'ready', tags };
      },
      () => {
        fileTags.value = { ...fileTags.value, status: fileTags.value.status === 'ready' ? 'ready' : 'failed' };
      },
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

export interface TagsOn {
  /** Put on this path itself (can be taken off here). */
  readonly own: readonly FileTag[];
  /** Coming from a folder it is in: the tag and that folder. */
  readonly inherited: readonly { readonly tag: FileTag; readonly from: string }[];
}

/** The tags on `path`, own and inherited. */
export function tagsOn(path: string, tags: readonly FileTag[] = fileTags.value.tags): TagsOn {
  const own: FileTag[] = [];
  const inherited: { tag: FileTag; from: string }[] = [];
  for (const tag of tags) {
    if (tag.paths.includes(path)) {
      own.push(tag);
      continue;
    }
    for (let folder = parentPath(path); folder; folder = parentPath(folder)) {
      if (tag.paths.includes(folder)) {
        inherited.push({ tag, from: folder });
        break;
      }
    }
  }
  return { own, inherited };
}

/** A tag as an entry shows it. */
export interface ShownTag {
  readonly name: string;
  readonly color: TagColor;
}

/**
 * The tags an entry shows: its own and those on a folder above it. Taken from
 * the person's tag list once it is read, which follows every change at once;
 * until then, from the folder listing.
 */
export function shownTags(entry: FileEntry, folder: Folder | null, state: TagsState = fileTags.value): readonly ShownTag[] {
  if (state.status === 'ready') {
    const { own, inherited } = tagsOn(entry.path, state.tags);
    return [...own, ...inherited.map((item) => item.tag)].map((tag) => ({ name: tag.name, color: tag.color }));
  }
  return entry.tags.map((name) => ({ name, color: tagColor(folder?.tagColors[name] ?? '') }));
}

/** Tags every one of `paths` has of its own. */
export function commonTags(paths: readonly string[], tags: readonly FileTag[] = fileTags.value.tags): FileTag[] {
  return tags.filter((tag) => paths.length > 0 && paths.every((path) => tag.paths.includes(path)));
}

async function link(id: number, path: string, on: boolean): Promise<void> {
  const url = `/api/user-tags/${id}/links`;
  const json = { kind: 'file', resource_key: path };
  if (on) await getEngine().http.post<unknown>(url, json);
  else await getEngine().http.request<unknown>(url, { method: 'DELETE', json });
}

/** Put tags on paths and take others off; how many links failed. */
export async function changeTags(paths: readonly string[], add: readonly number[], remove: readonly number[]): Promise<number> {
  const work: (() => Promise<void>)[] = [];
  const known = fileTags.value.tags;
  for (const path of paths) {
    for (const id of add) {
      if (!known.find((tag) => tag.id === id)?.paths.includes(path)) work.push(() => link(id, path, true));
    }
    for (const id of remove) work.push(() => link(id, path, false));
  }
  let failed = 0;
  // A few at a time: a tag on 500 files is 500 requests.
  for (let start = 0; start < work.length; start += 6) {
    const results = await Promise.allSettled(work.slice(start, start + 6).map((job) => job()));
    failed += results.filter((result) => result.status === 'rejected').length;
  }
  await loadFileTags(true);
  return failed;
}

/** Tests: forget the tags. */
export function resetTagsForTests(): void {
  fileTags.value = { status: 'idle', tags: [] };
  loading = null;
  again = null;
}
