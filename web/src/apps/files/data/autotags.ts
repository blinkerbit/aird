// Automatic tags (✦) on files: what the listing says Aird put on each entry,
// in words, and taking one off by hand or putting it back. The tags are the
// person's own and never shared; their names and the "why" come from Tags'
// messages (tags.auto.name.<key>, tags.auto.from.<kind>, tags.auto.about.<key>).
//   GET    /api/next/tags/auto/item?kind=file&key=<path>  {tags, removed, hidden}
//   GET    /api/next/tags/auto                            {rules: [{key, tagId}], hidden}
//   DELETE /api/next/tags/<id>/items?kind=file&key=<path>  take it off (it stays off)
//   POST   /api/next/tags/<id>/items {kind: 'file', key}  put it back
import { getEngine } from '@engine';
import { t } from '@lib/i18n';
import { isRaw, list, num, text, type AutoTag, type FileEntry, type Folder } from './types';

const BASE = '/api/next/tags';

/** "Photo", "Chat attachment". */
export function autoName(key: string): string {
  return t(`tags.auto.name.${key}`);
}

/** Origin kinds, by the words Tags has for them. */
const FROM: Readonly<Record<string, string>> = {
  'chat.conversation': 'chat',
  'chat.message': 'chat',
  'mail.email': 'mail',
  'mail.thread': 'mail',
  'mail.message': 'mail',
  'calendar.event': 'event',
  'booking.booking': 'booking',
  'files.folder': 'folder',
};

/** Why the tag is there: "From chat Family", else what the tag means ("Pictures of a screen."). */
export function autoWhy(tag: AutoTag): string {
  const origin = tag.origin;
  if (origin?.title) return t(`tags.auto.from.${FROM[origin.kind] ?? 'other'}`, { title: origin.title });
  return t(`tags.auto.about.${tag.key}`);
}

/** The chip's tooltip: "Automatic tag · From chat Family". */
export function autoTitle(tag: AutoTag): string {
  return t('files.auto.chipTitle', { why: autoWhy(tag) });
}

/** The automatic tags to draw on an entry, by name. */
export function shownAutoTags(entry: FileEntry): readonly AutoTag[] {
  return (entry.autoTags ?? []).toSorted((a, b) => autoName(a.key).localeCompare(autoName(b.key)));
}

export interface AutoItem {
  /** Keys on it now. */
  readonly tags: readonly string[];
  /** Keys taken off it by hand (each can be put back). */
  readonly removed: readonly string[];
  readonly hidden: boolean;
}

const keys = (value: unknown) => list(value).filter((key): key is string => typeof key === 'string' && key !== '');

/** The automatic tags on one file or folder now, and those taken off by hand. */
export async function readAutoItem(path: string, signal?: AbortSignal): Promise<AutoItem> {
  const reply = await getEngine().http.get<unknown>(`${BASE}/auto/item`, { query: { kind: 'file', key: path }, ...(signal ? { signal } : {}) });
  const raw = isRaw(reply) ? reply : {};
  return { tags: keys(raw['tags']), removed: keys(raw['removed']), hidden: raw['hidden'] === true };
}

/** Each automatic tag's row id, by key (Tags makes the row for a worked-out tag on first ask). */
export async function readAutoTagIds(known?: Folder | null): Promise<Readonly<Record<string, number>>> {
  const reply = await getEngine().http.get<unknown>(`${BASE}/auto`);
  const raw = isRaw(reply) ? reply : {};
  const out: Record<string, number> = { ...(known?.autoTagIds ?? {}) };
  for (const rule of list(raw['rules']).filter(isRaw)) {
    const key = text(rule['key']);
    const id = num(rule['tagId']);
    if (key && id > 0) out[key] = id;
  }
  return out;
}

/** Take an automatic tag off a file by hand; Aird won't put it back on its own. */
export async function takeOffAuto(tagId: number, path: string): Promise<void> {
  await getEngine().http.del<unknown>(`${BASE}/${tagId}/items`, { query: { kind: 'file', key: path } });
}

/** Put an automatic tag taken off by hand back on. */
export async function putBackAuto(tagId: number, path: string): Promise<void> {
  await getEngine().http.post<unknown>(`${BASE}/${tagId}/items`, { kind: 'file', key: path });
}
