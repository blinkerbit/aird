// Favourites: folders and files the person starred, kept on the server
// (/api/favorites), shown in Places and as a star on their rows.
import { computed, signal } from '@preact/signals';
import * as api from './api';

export interface FavoritesState {
  readonly status: 'idle' | 'loading' | 'ready' | 'failed';
  /** Newest first. */
  readonly paths: readonly string[];
}

export const favorites = signal<FavoritesState>({ status: 'idle', paths: [] });
export const favoriteSet = computed(() => new Set(favorites.value.paths));

let loading: Promise<void> | null = null;

export function loadFavorites(force = false): Promise<void> {
  if (loading) return loading;
  if (!force && favorites.value.status === 'ready') return Promise.resolve();
  if (favorites.value.status !== 'ready') favorites.value = { ...favorites.value, status: 'loading' };
  loading = api
    .readFavorites()
    .then(
      (paths) => {
        favorites.value = { status: 'ready', paths };
      },
      () => {
        favorites.value = { ...favorites.value, status: favorites.value.status === 'ready' ? 'ready' : 'failed' };
      },
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Star or unstar, shown at once; put back when the server refuses. */
export async function toggleFavorite(path: string): Promise<boolean> {
  const before = favorites.value;
  const on = !before.paths.includes(path);
  favorites.value = { ...before, paths: on ? [path, ...before.paths] : before.paths.filter((item) => item !== path) };
  try {
    const now = await api.toggleFavorite(path);
    if (now !== on) favorites.value = { ...favorites.value, paths: now ? [path, ...favorites.value.paths.filter((item) => item !== path)] : favorites.value.paths.filter((item) => item !== path) };
    return now;
  } catch (error) {
    favorites.value = before;
    throw error;
  }
}

function affected(paths: readonly string[], from: string): string[] {
  return paths.filter((path) => path === from || path.startsWith(`${from}/`));
}

/**
 * A path was renamed or moved: its stars (and those of what it holds) follow
 * it. The server keeps favourites by path and doesn't move them itself.
 */
export async function moveFavorites(from: string, to: string): Promise<void> {
  await loadFavorites();
  const hit = affected(favorites.value.paths, from);
  if (!hit.length) return;
  const moved = (path: string) => to + path.slice(from.length);
  favorites.value = { ...favorites.value, paths: favorites.value.paths.map((path) => (hit.includes(path) ? moved(path) : path)) };
  await Promise.allSettled(hit.flatMap((path) => [api.toggleFavorite(path), api.toggleFavorite(moved(path))]));
}

/** Paths were deleted: their stars (and those of what they held) go too. */
export async function dropFavorites(paths: readonly string[]): Promise<void> {
  await loadFavorites();
  const hit = paths.flatMap((path) => affected(favorites.value.paths, path));
  if (!hit.length) return;
  favorites.value = { ...favorites.value, paths: favorites.value.paths.filter((path) => !hit.includes(path)) };
  await Promise.allSettled(hit.map((path) => api.toggleFavorite(path)));
}

/** Tests: forget the favourites. */
export function resetFavoritesForTests(): void {
  favorites.value = { status: 'idle', paths: [] };
  loading = null;
}
