// Tags over HTTP (aird/next/tags): your tags with their people and counts,
// tags others put you on, what a tag is on, and the admin's ABAC tags.
// Colours are theme tokens (TagColor), never hex.
import { useEffect, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { getEngine } from '@engine';

export interface TagCounts {
  readonly files: number;
  readonly polls: number;
  readonly lists: number;
  readonly meetings: number;
}

export interface MyTag {
  readonly id: number;
  readonly name: string;
  readonly color: TagColor;
  readonly people: readonly string[];
  readonly counts: TagCounts;
  readonly createdAt: string;
}

export interface SharedTag {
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
}

export interface FileItem {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly folder: boolean;
  readonly exists: boolean;
  readonly url: string;
}

export interface LinkedItem {
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly exists: boolean;
}

export type ItemKind = 'file' | 'poll' | 'list' | 'meet';

export interface Items {
  readonly tag: { readonly id: number; readonly name: string; readonly owner: string; readonly mine: boolean; readonly color: TagColor; readonly people?: readonly string[] };
  readonly files: readonly FileItem[];
  readonly polls: readonly LinkedItem[];
  readonly lists: readonly LinkedItem[];
  readonly meetings: readonly LinkedItem[];
}

export interface AbacItems {
  readonly tag: { readonly name: string; readonly color: TagColor };
  readonly files: readonly FileItem[];
  readonly truncated: boolean;
}

export interface TagChange {
  readonly name?: string;
  readonly color?: TagColor;
  readonly people?: readonly string[];
}

const BASE = '/api/next/tags';
const http = () => getEngine().http;

export const getOverview = (signal?: AbortSignal) => http().get<Overview>(BASE, signal ? { signal } : {});
export const createTag = (change: TagChange & { readonly name: string }) => http().post<MyTag>(BASE, change);
export const updateTag = (id: number, change: TagChange) => http().patch<MyTag>(`${BASE}/${id}`, change);
export const deleteTag = (id: number) => http().del<unknown>(`${BASE}/${id}`);
export const getItems = (id: number, signal?: AbortSignal) => http().get<Items>(`${BASE}/${id}/items`, signal ? { signal } : {});
export const untag = (id: number, kind: ItemKind, key: string) => http().del<unknown>(`${BASE}/${id}/items`, { query: { kind, key } });
/** Put a tag back on something (Undo after untag): the tag-link API Files and the dialogs use. */
export const retag = (id: number, kind: ItemKind, key: string) => http().post<unknown>(`/api/user-tags/${id}/links`, { kind, resource_key: key });
export const getAbacItems = (name: string, signal?: AbortSignal) => http().get<AbacItems>(`${BASE}/abac`, { query: { name }, ...(signal ? { signal } : {}) });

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
