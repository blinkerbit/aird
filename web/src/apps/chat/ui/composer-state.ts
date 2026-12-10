// What's being written in each conversation (or Secure Chat room, keyed
// "secure:<room>"): the draft, the message being answered or edited, and
// files waiting to go. Kept in memory while the page is open.
import { signal, type Signal } from '@preact/signals';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { SharedPath } from '../data/share';

export interface ReplyTarget {
  readonly id: string;
  readonly quote: string;
}

export interface EditTarget {
  readonly id: string;
  /** The body as it was, in composer form. */
  readonly original: string;
}

export interface ComposerState {
  readonly text: Signal<string>;
  readonly reply: Signal<ReplyTarget | null>;
  readonly editing: Signal<EditTarget | null>;
  readonly files: Signal<readonly File[]>;
  readonly paths: Signal<readonly SharedPath[]>;
}

/** Most files one message may carry (server limit). */
export const MAX_ATTACHMENTS = 10;

const states = new Map<string, ComposerState>();

export function composerFor(key: string): ComposerState {
  let found = states.get(key);
  if (!found) {
    found = {
      text: signal(''),
      reply: signal<ReplyTarget | null>(null),
      editing: signal<EditTarget | null>(null),
      files: signal<readonly File[]>([]),
      paths: signal<readonly SharedPath[]>([]),
    };
    states.set(key, found);
  }
  return found;
}

function pendingCount(state: ComposerState): number {
  return state.files.value.length + state.paths.value.length;
}

function sameFile(a: File, b: File): boolean {
  return a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
}

/** Add files to a conversation's composer: duplicates are skipped, at most 10 in all. */
export function stageFiles(key: string, files: readonly File[]): void {
  const state = composerFor(key);
  const fresh = files.filter((f, at) => !state.files.value.some((have) => sameFile(have, f)) && files.findIndex((other) => sameFile(other, f)) === at);
  const room = MAX_ATTACHMENTS - pendingCount(state);
  if (fresh.length > room) toast({ message: t('chat.composer.tooMany', { count: MAX_ATTACHMENTS }), tone: 'warning' });
  if (room <= 0) return;
  state.files.value = [...state.files.value, ...fresh.slice(0, room)];
}

/** Add server paths (files or folders); the same path twice is ignored. */
export function stagePaths(key: string, paths: readonly SharedPath[]): void {
  const state = composerFor(key);
  const fresh = paths.filter((p) => p.path && !state.paths.value.some((have) => have.path === p.path));
  const room = MAX_ATTACHMENTS - pendingCount(state);
  if (fresh.length > room) toast({ message: t('chat.composer.tooMany', { count: MAX_ATTACHMENTS }), tone: 'warning' });
  if (room <= 0) return;
  state.paths.value = [...state.paths.value, ...fresh.slice(0, room)];
}

const uploads = new Map<string, AbortController>();

/** An upload's stop handle, while it runs. */
export function trackUpload(key: string): AbortController {
  const controller = new AbortController();
  uploads.set(key, controller);
  return controller;
}

export function untrackUpload(key: string, controller: AbortController): void {
  if (uploads.get(key) === controller) uploads.delete(key);
}

export function isUploading(key: string): boolean {
  return uploads.has(key);
}

/** Stop the conversation's upload; its files go back into the composer. */
export function stopUpload(key: string): void {
  uploads.get(key)?.abort();
}
