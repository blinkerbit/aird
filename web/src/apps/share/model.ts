// Shares as the screens use them, made from the server's share rows
// (/share/list, /api/share/details_by_id), and the plain rules around them:
// who can open a link, what it is called, when it stops working.

/** Who can open the link. */
export type Access = 'anyone' | 'code' | 'people';
export type ShareKind = 'static' | 'dynamic' | 'tag';

export interface Share {
  readonly id: string;
  /** ISO time; '' when unknown. */
  readonly created: string;
  readonly owner: string;
  readonly paths: readonly string[];
  /** People who may open it (signed in). */
  readonly viewers: readonly string[];
  /** People who may add and remove its files. */
  readonly editors: readonly string[];
  /** The access code, when this person may see it. */
  readonly code: string | null;
  readonly hasCode: boolean;
  readonly kind: ShareKind;
  /** For tag shares: the tag. */
  readonly tag: string;
  readonly allow: readonly string[];
  readonly avoid: readonly string[];
  /** ISO time the link stops working; '' for never. */
  readonly expires: string;
  /** Downloads so far (details only). */
  readonly downloads: number | null;
  readonly isOwner: boolean;
  readonly canEditFiles: boolean;
  /** '/shared/<id>'. */
  readonly url: string;
}

type Raw = Readonly<Record<string, unknown>>;
const isRaw = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const names = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []);

/** A share row from the server; null when it has no id. */
export function toShare(raw: unknown): Share | null {
  if (!isRaw(raw)) return null;
  const id = text(raw['id']);
  if (!id) return null;
  const kind = text(raw['share_type']);
  const code = text(raw['secret_token']) || null;
  const downloads = raw['download_count'];
  return {
    id,
    created: text(raw['created']),
    owner: text(raw['created_by']),
    paths: names(raw['paths']),
    viewers: names(raw['allowed_users']),
    editors: names(raw['modify_users']),
    code,
    hasCode: code !== null || raw['has_token'] === true,
    kind: kind === 'dynamic' || kind === 'tag' ? kind : 'static',
    tag: text(raw['tag_name']),
    allow: names(raw['allow_list']),
    avoid: names(raw['avoid_list']),
    expires: text(raw['expiry_date']),
    downloads: typeof downloads === 'number' ? downloads : null,
    isOwner: raw['is_owner'] === true || raw['can_manage'] === true,
    canEditFiles: raw['can_edit_paths'] === true,
    url: `/shared/${encodeURIComponent(id)}`,
  };
}

export function accessOf(share: Pick<Share, 'hasCode' | 'viewers' | 'editors'>): Access {
  if (share.hasCode) return 'code';
  return share.viewers.length || share.editors.length ? 'people' : 'anyone';
}

/** `text` without slashes at either end. */
export function trimSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === '/') start += 1;
  while (end > start && text[end - 1] === '/') end -= 1;
  return text.slice(start, end);
}

/** The last part of a path: 'Work/report.pdf' -> 'report.pdf'. */
export function baseName(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  const clean = path.slice(0, end);
  return clean.slice(clean.lastIndexOf('/') + 1) || clean;
}

/** The folder every path is in ('' when they are in different places or at the top). */
export function commonFolder(paths: readonly string[]): string {
  if (paths.length < 2) return '';
  const split = paths.map((path) => cleanPath(path).split('/').slice(0, -1));
  const first = split[0] ?? [];
  let depth = 0;
  while (depth < first.length && split.every((parts) => parts[depth] === first[depth])) depth += 1;
  return first.slice(0, depth).join('/');
}

export interface ShareLabel {
  /** The tag, the folder its files are in, or its first file or folder. */
  readonly name: string;
  /** Files or folders besides the one named ("and 2 more"). */
  readonly more: number;
  /** For a static share of a folder's files: how many files. */
  readonly files: number;
}

/** What a share is called. */
export function shareName(share: Pick<Share, 'kind' | 'tag' | 'paths'>): ShareLabel {
  if (share.kind === 'tag') return { name: share.tag, more: 0, files: 0 };
  const folder = commonFolder(share.paths);
  if (folder && share.kind === 'static') return { name: baseName(folder), more: 0, files: share.paths.length };
  const first = share.paths[0];
  return { name: first ? baseName(first) : '', more: Math.max(0, share.paths.length - 1), files: 0 };
}

export function expiresAt(share: Pick<Share, 'expires'>): number | null {
  if (!share.expires) return null;
  const raw = share.expires.trim();
  // Stored without a zone means UTC (aird/db/shares.py is_share_expired).
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : null;
}

export function isExpired(share: Pick<Share, 'expires'>, now = Date.now()): boolean {
  const at = expiresAt(share);
  return at !== null && at <= now;
}

/** The link as people open it: https://host/shared/<id>. */
export function absoluteUrl(path: string): string {
  return new URL(path, globalThis.location.origin).href;
}

/** Quick expiry choices, in days; 0 is never. */
export const EXPIRY_DAYS = [1, 7, 30, 0] as const;
export const DEFAULT_EXPIRY_DAYS = 30;
const DAY_MS = 86_400_000;

/** The ISO time a link made now stops working after `days` (0: never, ''). */
export function expiryIn(days: number, now = Date.now()): string {
  return days > 0 ? new Date(now + days * DAY_MS).toISOString() : '';
}

/** Patterns typed one per line or separated by commas. */
export function parsePatterns(textValue: string): string[] {
  return [
    ...new Set(
      textValue
        .split(/[\n,]/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

/** The settings the share form edits, as the server stores them. */
export interface ShareSettings {
  readonly access: Access;
  readonly viewers: readonly string[];
  readonly editors: readonly string[];
  readonly kind: ShareKind;
  readonly expires: string;
  readonly allow: readonly string[];
  readonly avoid: readonly string[];
}

/** What can't be saved, as a message key; null when the settings are fine. */
export function settingsProblem(settings: ShareSettings): 'share.form.needPeople' | 'share.form.editorsNeedSignIn' | null {
  if (settings.access === 'people' && !settings.viewers.length && !settings.editors.length) return 'share.form.needPeople';
  if (settings.access === 'anyone' && settings.editors.length) return 'share.form.editorsNeedSignIn';
  return null;
}

/** The users and code fields of /share/create and /share/update for these settings. */
export function accessFields(settings: ShareSettings): { allowed_users: string[]; modify_users: string[]; disable_token: boolean } {
  const anyone = settings.access === 'anyone';
  return {
    allowed_users: anyone ? [] : [...settings.viewers],
    modify_users: anyone ? [] : [...settings.editors],
    disable_token: settings.access !== 'code',
  };
}

export function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** Paths for a files.path selection id ('Work/a.txt'; the files section leaves out the leading slash). */
export function cleanPath(path: string): string {
  return trimSlashes(path.replaceAll('\\', '/'));
}
