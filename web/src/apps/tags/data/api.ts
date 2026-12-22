// Tags over HTTP (aird/next/tags): your tags with their people, groups and
// counts, tags others put you on, what a tag is on, the admin's ABAC tags, and
// the automatic tags Aird puts on things by itself.
// Colours are theme tokens (TagColor), never hex. With end-to-end encryption
// (flag e2ee) names arrive sealed and are opened here, on the device
// (../e2ee/open.ts), and new names are sealed before they are sent
// (../e2ee/save.ts); see docs/build-notes/e2ee-built-G.md, "Tags". Both load only when
// needed, so answers without sealed names never load them.
import { useEffect, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { isSealedName, itemsSealed, NEW_NAME_FIELD, overviewSealed } from '../e2ee/sealed';

export interface TagCounts {
  readonly files: number;
  readonly polls: number;
  readonly lists: number;
  readonly meetings: number;
}

/** A group on a tag's people (aird/next/tags/groups.py): a group chat, another of your tags, an organization group. */
export interface GroupInfo {
  /** 'chat:<id>', 'tag:<id>' or 'org:<id>'. */
  readonly id: string;
  readonly kind: 'chat' | 'tag' | 'org' | '';
  readonly name: string;
  readonly members: number;
  /** paused: whoever added it has left it, so it gives nothing until they're back; gone: deleted. */
  readonly state: 'ok' | 'paused' | 'gone';
  readonly owner?: string;
  /** Who is in it: only for the group's own members. */
  readonly people?: readonly string[];
  /** End to end: `name` is fallback words, this the sealed name, opened with nameSpace / nameField. */
  readonly sealedName?: string;
  readonly nameSpace?: string;
  readonly nameField?: string;
}

/** What an end-to-end name brings (docs/build-notes/e2ee-built-G.md, "Tags"). */
export interface SealedName {
  /** Where the server's sealed name opens (self:<owner> or tag:<id>). */
  readonly nameSpace?: string;
  /** Someone else's name this person can't open: `name` is fallback words. */
  readonly nameLocked?: boolean;
  /** The name was sealed (shown opened). */
  readonly sealed?: boolean;
  /** Couldn't be opened on this device: `name` is fallback words. */
  readonly locked?: boolean;
  /** The field that opened it. */
  readonly sealedField?: string;
}

export interface MyTag extends SealedName {
  readonly id: number;
  readonly name: string;
  readonly color: TagColor;
  readonly people: readonly string[];
  /** Groups whose members are on the tag, now and later. */
  readonly groups?: readonly GroupInfo[];
  /** People never on the tag, even through a group. */
  readonly except?: readonly string[];
  readonly counts: TagCounts;
  readonly createdAt: string;
  /** Shared, but its name is sealed where only you can open it: your device seals it again. */
  readonly nameReseal?: boolean;
  /** The stored name's digest, for the migration's If-Match (flag e2ee only). */
  readonly version?: string;
}

/** One automatic tag (aird/next/tags/auto.py) as Tags and Profile show it. */
export interface AutoRule {
  /** Fixed key; its name is t(`tags.auto.name.${key}`), its meaning t(`tags.auto.about.${key}`). */
  readonly key: string;
  readonly kinds: readonly string[];
  /** Stays once true (from a chat, an email attachment). */
  readonly history: boolean;
  /** Worked out when read (shared, overdue). */
  readonly computed: boolean;
  readonly on: boolean;
  /** The admin turned it off for everyone. */
  readonly adminOff: boolean;
  readonly count: number;
  readonly color: TagColor;
  /** Its tag, to open in Tags; null until it is on something. */
  readonly tagId: number | null;
}

export interface SharedTag extends SealedName {
  readonly id: number;
  readonly name: string;
  readonly owner: string;
  readonly color: TagColor;
  readonly counts: TagCounts;
}

export interface AbacTag {
  readonly name: string;
  readonly color: TagColor;
}

export interface Overview {
  readonly tags: readonly MyTag[];
  readonly shared: readonly SharedTag[];
  readonly abac: readonly AbacTag[];
  readonly auto?: readonly AutoRule[];
}

/** Where an automatic tag came from ("From chat Family"). */
export interface Origin {
  readonly kind?: string;
  readonly id?: string;
  readonly title?: string;
  readonly url?: string;
}

export interface FileItem {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly folder: boolean;
  readonly exists: boolean;
  readonly url: string;
  readonly origin?: Origin | null;
}

export interface LinkedItem {
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly exists: boolean;
  readonly origin?: Origin | null;
  /** Lines: the list they're in. */
  readonly list?: string;
  /** End to end: the space and field a sealed title (or list name) opens with. */
  readonly titleSpace?: string;
  readonly titleField?: string;
  readonly listSpace?: string;
  readonly listField?: string;
  /** Couldn't be opened on this device: `title` is fallback words. */
  readonly locked?: boolean;
}

export type ItemKind = 'file' | 'poll' | 'list' | 'meet';
/** Automatic tags are also on lines, mail and events. */
export type AutoKind = ItemKind | 'line' | 'mail' | 'event';

export interface Items {
  readonly tag: SealedName & {
    readonly id: number;
    readonly name: string;
    readonly owner: string;
    readonly mine: boolean;
    readonly color: TagColor;
    readonly people?: readonly string[];
    /** The automatic tag's key; absent for every other tag. */
    readonly auto?: string;
  };
  readonly files: readonly FileItem[];
  readonly polls: readonly LinkedItem[];
  readonly lists: readonly LinkedItem[];
  readonly meetings: readonly LinkedItem[];
  readonly lines?: readonly LinkedItem[];
  readonly mail?: readonly LinkedItem[];
  readonly events?: readonly LinkedItem[];
  /** Automatic tags: what it was taken off by hand (it stays off those). */
  readonly removed?: readonly { readonly kind: AutoKind; readonly key: string }[];
}

export interface AbacItems {
  readonly tag: { readonly name: string; readonly color: TagColor };
  readonly files: readonly FileItem[];
  readonly truncated: boolean;
}

export interface TagChange {
  readonly name?: string;
  /** With a sealed name: the space it was sealed in. */
  readonly nameSpace?: string;
  readonly color?: TagColor;
  readonly people?: readonly string[];
  /** Group ids ('chat:<id>', 'tag:<id>', 'org:<id>'). */
  readonly groups?: readonly string[];
  readonly except?: readonly string[];
}

/** A group you're in, for the people field (GET /api/refs/groups). */
export interface GroupChoice {
  readonly id: string;
  readonly name: string;
  readonly kind: 'chat' | 'tag' | 'org';
  readonly members: number;
  readonly owner?: string;
  readonly token?: string;
}

export interface AutoSettings {
  readonly rules: readonly AutoRule[];
  readonly hidden: boolean;
}

const BASE = '/api/next/tags';
const http = () => getEngine().http;

/** The overview as the server sends it (sealed names unopened): the migration and the reseal pass. */
export const getRawOverview = (signal?: AbortSignal) => http().get<Overview>(BASE, signal ? { signal } : {});
/** The overview with names opened on this device. */
export async function getOverview(signal?: AbortSignal): Promise<Overview> {
  const raw = await getRawOverview(signal);
  return overviewSealed(raw) ? (await import('../e2ee/open')).openOverview(raw) : raw;
}
const patchTag = (id: number, change: TagChange) => http().patch<MyTag>(`${BASE}/${id}`, change);
/** A saved tag as the screens show it: the name they typed, not the sealed one. */
const shown = (saved: MyTag, name: string | undefined): MyTag => (name !== undefined && isSealedName(saved.name) ? { ...saved, name, sealed: true } : saved);

/** Make a tag: its name sealed first when it goes end to end, then sealed again with its new id. */
export async function createTag(change: TagChange & { readonly name: string }): Promise<MyTag> {
  const { sealChange, settleName, settleOf } = await import('../e2ee/save');
  const made = await http().post<MyTag>(BASE, await sealChange(null, change));
  const settled = await settleName(settleOf(made, change.name, true), patchTag);
  return shown(settled ?? made, change.name);
}

/** Change a tag; `tag` (as shown) says whether it is shared, for where its name goes. */
export async function updateTag(id: number, change: TagChange, tag: MyTag | null = null): Promise<MyTag> {
  // A new name, or new people (the name may have to move to the tag's own space).
  const moved = change.name !== undefined || change.people !== undefined || change.groups !== undefined;
  if (!moved) return patchTag(id, change);
  const { sealChange, settleName, settleOf } = await import('../e2ee/save');
  const saved = await patchTag(id, await sealChange(tag, change));
  const name = change.name ?? (tag && !tag.locked ? tag.name : undefined);
  // A name kept as it was may still be sealed without the id (opened with tag:name).
  const fresh = change.name === undefined && tag?.sealedField === NEW_NAME_FIELD;
  const settled = name === undefined ? null : await settleName(settleOf(saved, name, fresh), patchTag);
  return shown(settled ?? saved, name);
}

/** Put a tag's name right (the reseal pass). */
export const resealTag = patchTag;
export const deleteTag = (id: number) => http().del<unknown>(`${BASE}/${id}`);
export async function getItems(id: number, signal?: AbortSignal): Promise<Items> {
  const raw = await http().get<Items>(`${BASE}/${id}/items`, signal ? { signal } : {});
  return itemsSealed(raw) ? (await import('../e2ee/open')).openItems(raw) : raw;
}
export const untag = (id: number, kind: ItemKind, key: string) => http().del<unknown>(`${BASE}/${id}/items`, { query: { kind, key } });
/** Put a tag back on something (Undo after untag): the tag-link API Files and the dialogs use. */
export const retag = (id: number, kind: ItemKind, key: string) => http().post<unknown>(`/api/user-tags/${id}/links`, { kind, resource_key: key });
export const getAbacItems = (name: string, signal?: AbortSignal) => http().get<AbacItems>(`${BASE}/abac`, { query: { name }, ...(signal ? { signal } : {}) });
/** Take an automatic tag off one thing by hand (it stays off), or put it back. */
export const untagAuto = (id: number, kind: AutoKind, key: string) => http().del<unknown>(`${BASE}/${id}/items`, { query: { kind, key } });
export const putBack = (id: number, kind: AutoKind, key: string) => http().post<unknown>(`${BASE}/${id}/items`, { kind, key });
export const searchGroups = (q: string, signal?: AbortSignal) => http().get<{ readonly groups: readonly GroupChoice[] }>('/api/refs/groups', { query: { q }, ...(signal ? { signal } : {}) });
/** Who is in a group (only its members are told). */
export const getGroup = (id: string) => http().get<GroupInfo>(`${BASE}/groups/${id}`);
export const getAuto = (signal?: AbortSignal) => http().get<AutoSettings>(`${BASE}/auto`, signal ? { signal } : {});
export const setAutoOn = (key: string, on: boolean) => http().put<AutoRule>(`${BASE}/auto/${key}`, { on });

export interface Loaded<T> {
  /** undefined while loading for the first time. */
  readonly data: T | undefined;
  readonly error: unknown;
  readonly loading: boolean;
  readonly reload: () => void;
}

/** Load with `load`, again when `key` changes or on reload(); keeps showing the last answer meanwhile. */
export function useLoad<T>(key: string, load: (signal: AbortSignal) => Promise<T>): Loaded<T> {
  const [data, setData] = useState<{ readonly key: string; readonly value: T } | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [round, setRound] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    setLoading(true);
    load(stop.signal).then(
      (value) => {
        setData({ key, value });
        setError(null);
        setLoading(false);
      },
      (failure: unknown) => {
        if (stop.signal.aborted) return;
        setError(failure);
        setLoading(false);
      },
    );
    return () => stop.abort();
  }, [key, round]);
  return { data: data?.key === key ? data.value : undefined, error, loading, reload: () => setRound((value) => value + 1) };
}

function lookUp(overview: Overview, wanted: string): string | null {
  const mine = overview.tags.find((tag) => tag.name.toLocaleLowerCase() === wanted);
  if (mine) return `/tags?tag=${mine.id}`;
  const shared = overview.shared.filter((tag) => tag.name.toLocaleLowerCase() === wanted || `${tag.name} (${tag.owner})`.toLocaleLowerCase() === wanted);
  if (shared.length === 1 && shared[0]) return `/tags?tag=${shared[0].id}`;
  const abac = overview.abac.find((tag) => tag.name.toLocaleLowerCase() === wanted);
  return abac ? `/tags?abac=${encodeURIComponent(abac.name)}` : null;
}

/**
 * Where a tag name (from /tagged/<name>) leads: your tag, one shared with you
 * ("name" or "name (owner)"), an admin tag, or nowhere. Old pages wrote spaces
 * in these links as "+", so that is tried too.
 */
export function resolveName(overview: Overview, name: string): string | null {
  const wanted = name.trim().toLocaleLowerCase();
  return lookUp(overview, wanted) ?? (wanted.includes('+') ? lookUp(overview, wanted.replaceAll('+', ' ')) : null);
}

export function total(counts: TagCounts): number {
  return counts.files + counts.polls + counts.lists + counts.meetings;
}
