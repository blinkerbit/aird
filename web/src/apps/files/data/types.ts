// What Files shows: entries in a folder, as the server lists them
// (GET /api/files/<folder>), read defensively so a missing field never breaks
// a screen.
import { joinPath } from '@lib/files';

export interface FileEntry {
  /** From the person's top folder: 'Work/Q1/report.pdf'. */
  readonly path: string;
  readonly name: string;
  readonly isDir: boolean;
  /** Bytes; 0 for folders. */
  readonly size: number;
  /** How many entries a folder holds, when the server counted them. */
  readonly childCount: number | null;
  /** Milliseconds since 1970; 0 when unknown. */
  readonly modified: number;
  /** Shared with someone (a share link or a person). */
  readonly shared: boolean;
  /** The person's own tags on it, and on folders above it (display names). */
  readonly tags: readonly string[];
  /** A folder an admin mounted at the top for this person: it can't be renamed, moved or deleted. */
  readonly mount?: boolean;
  /** False for a read-only mount: nothing in it may change. */
  readonly writable?: boolean;
}

export interface Folder {
  readonly path: string;
  readonly entries: readonly FileEntry[];
  /** The person's tag name → its colour (hex), for the chips. */
  readonly tagColors: Readonly<Record<string, string>>;
  /** Whether this person may tag here (signed in). */
  readonly canTag: boolean;
}

type Raw = Readonly<Record<string, unknown>>;

export function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : [];
}

export function toEntry(folder: string, raw: Raw): FileEntry | null {
  const name = text(raw['name']);
  if (!name || name.includes('/')) return null;
  const isDir = raw['is_dir'] === true;
  const childCount = raw['child_count'];
  return {
    path: joinPath(folder, name),
    name,
    isDir,
    size: isDir ? 0 : num(raw['size_bytes']),
    childCount: typeof childCount === 'number' ? childCount : null,
    modified: num(raw['modified_timestamp']) * 1000,
    shared: raw['is_shared'] === true,
    tags: list(raw['tags']).filter((tag): tag is string => typeof tag === 'string' && tag !== ''),
    ...(raw['is_mount'] === true ? { mount: true, writable: raw['writable'] !== false } : {}),
  };
}

export function toFolder(path: string, reply: unknown): Folder {
  const raw = isRaw(reply) ? reply : {};
  const colors = isRaw(raw['tag_colors']) ? raw['tag_colors'] : {};
  return {
    path,
    entries: list(raw['files'])
      .filter(isRaw)
      .map((entry) => toEntry(path, entry))
      .filter((entry): entry is FileEntry => entry !== null),
    tagColors: Object.fromEntries(Object.entries(colors).filter((pair): pair is [string, string] => typeof pair[1] === 'string')),
    canTag: raw['can_tag'] === true,
  };
}

/** A path from a route: no leading, trailing or doubled slashes, no '.' or '..' parts. */
export function cleanPath(path: string | undefined): string {
  return (path ?? '')
    .split('/')
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .join('/');
}

/** The last part of a path ('' for the top). */
export function baseName(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? path : path.slice(slash + 1);
}
