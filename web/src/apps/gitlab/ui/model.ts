// What every tab of the page knows about the folder it shows: the link in
// effect (maybe set further up), whether there is a token, the folder's
// entries with their comment and ticket counts, and the newest pipeline.
// Answers that depend only on the link (CI, merge requests, the board) are
// kept by link, so moving between folders under one link reads them once.
import { signal as createSignal } from '@preact/signals';
import type { Binding, IssuesByName, Pipeline, Status } from '../data/api';
import { NAMES_LIMIT, readCommentCounts, readIssuesFor, readLatestPipeline, readStatus } from '../data/api';
import { readFolder, type Entry } from '../data/folder';
import type { Place } from '../data/paths';
import { useResource, type Resource } from './resource';

/** Answers that change when the token or the cached tickets change: their keys carry these. */
export interface Generations {
  /** Bumped when the token is saved or removed. */
  readonly token: number;
  /** Bumped after "Refresh tickets". */
  readonly tickets: number;
}

// Module-wide like the answers they key (resource.ts): leaving the page and
// coming back must not find answers read before a refresh or a token change.
const generations = createSignal<Generations>({ token: 0, tickets: 0 });

/** The current generations (a component reading them re-renders when one is bumped). */
export function currentGenerations(): Generations {
  return generations.value;
}

/** After a token change or a refresh of the tickets: answers that depend on it are read again. */
export function bumpGeneration(which: keyof Generations): void {
  const now = generations.value;
  generations.value = { ...now, [which]: now[which] + 1 };
}

export interface FolderModel {
  readonly path: string;
  readonly status: Resource<Status>;
  readonly entries: Resource<Entry[]>;
  /** Comments on each entry (a folder's count includes what is inside it). */
  readonly counts: Resource<Record<string, number>>;
  /** Cached GitLab issues mentioning each entry; idle without a link and a token. */
  readonly issues: Resource<IssuesByName>;
  readonly ci: Resource<Pipeline | null>;
  readonly binding: Binding | null;
  readonly linked: boolean;
  readonly tokenReady: boolean;
  /** Linked and a token is there: GitLab can be asked. */
  readonly ready: boolean;
  readonly canWrite: boolean;
  /** The same for every folder under one link (and one token). */
  readonly linkKey: string;
  /** For keys of answers that come from the cached tickets. */
  readonly ticketsKey: string;
  /** More entries than get counts. */
  readonly capped: boolean;
}

/** A short, stable fingerprint of a list of names (FNV-1a). */
export function fingerprint(names: readonly string[]): string {
  let hash = 0x811c9dc5;
  const text = names.join('\n');
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${names.length}:${(hash >>> 0).toString(36)}`;
}

export function linkKeyOf(binding: Binding | null, generations: Generations): string {
  const link = binding ? [binding.folder, binding.updatedAt, binding.host, binding.codeProject, binding.issuesProject, binding.boardIid ?? ''].join('|') : 'none';
  return `t${generations.token}|${link}`;
}

const NO_NAMES: readonly string[] = [];

export function useFolder(path: string): FolderModel {
  const generations = currentGenerations();
  // Not keyed by the token: after a token change the status is read again in
  // place (GitlabPage), so nothing below it unmounts while it reads.
  const status = useResource(`status|${path}`, (signal) => readStatus(path, signal));
  const entries = useResource(`list|${path}`, (signal) => readFolder(path, signal));
  const names = entries.data?.map((entry) => entry.name) ?? NO_NAMES;
  const namesKey = entries.data ? fingerprint(names) : null;
  const binding = status.data?.binding ?? null;
  const tokenReady = status.data?.tokenConfigured === true;
  const linked = binding !== null;
  const ready = linked && tokenReady;
  const linkKey = linkKeyOf(binding, generations);
  const ticketsKey = `${linkKey}|k${generations.tickets}`;
  const counts = useResource(namesKey === null ? null : `counts|${path}|${namesKey}`, (signal) => readCommentCounts(path, names, signal));
  const issues = useResource(namesKey !== null && ready ? `issues|${ticketsKey}|${path}|${namesKey}` : null, (signal) => readIssuesFor(path, names, signal));
  const ci = useResource(ready ? `ci|${linkKey}` : null, (signal) => readLatestPipeline(path, signal), { freshMs: 60_000 });
  return {
    path,
    status,
    entries,
    counts,
    issues,
    ci,
    binding,
    linked,
    tokenReady,
    ready,
    canWrite: status.data?.canWrite ?? false,
    linkKey,
    ticketsKey,
    capped: names.length > NAMES_LIMIT,
  };
}

export interface GoOptions {
  /** Add a history entry (opening an item), so Back closes it. Default: replace. */
  readonly push?: boolean;
}

/** What the tabs may ask of the page. */
export interface PageActions {
  /** Change the URL: folder and tab changes replace it; opening an item pushes. */
  readonly go: (place: Partial<Place>, options?: GoOptions) => void;
  /** Where `place` is, for links (a middle click opens it in a new tab). */
  readonly href: (place: Partial<Place>) => string;
  readonly openLink: () => Promise<void>;
  readonly openToken: () => Promise<void>;
  /** Read the tickets from GitLab again; rejects (after saying why) when that failed. */
  readonly refreshTickets: () => Promise<void>;
  /** Comments changed somewhere in this folder: read the counts again. */
  readonly countsChanged: () => void;
  /** "Home" for the top, else the folder's path. */
  readonly folderName: (path: string) => string;
}
