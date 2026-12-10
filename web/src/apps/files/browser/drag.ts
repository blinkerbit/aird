// Dragging entries: onto a folder (a row, a crumb, a place) to move them there
// (Ctrl or Alt: copy), into another section as entity refs, into a text field
// as links, and out of the browser (one file, in Chrome and Edge, which honour
// DownloadURL) as a download.
import type { DragPayload, EntityRef } from '@contracts/wire.generated';
import { downloadUrl } from '../data/api';
import { entryUrl, refOf } from '../data/refs';
import type { FileEntry } from '../data/types';

/** Files' own drag type: the paths, so a drop knows they are entries of this person's Files. */
export const PATHS_TYPE = 'application/x-aird-files+json';
const ENTITIES_TYPE = 'application/x-aird-entities+json';

/** What a drag of these entries carries. */
export function dragData(entries: readonly FileEntry[], origin = globalThis.location?.origin ?? ''): Map<string, string> {
  const data = new Map<string, string>();
  const refs = entries.map(refOf);
  const [first, ...rest] = refs;
  if (!first) return data;
  const payload: DragPayload = { v: 1, source: 'files', effect: 'move', items: [first, ...rest] as [EntityRef, ...EntityRef[]] };
  data.set(PATHS_TYPE, JSON.stringify(entries.map((entry) => entry.path)));
  data.set(ENTITIES_TYPE, JSON.stringify(payload));
  const links = entries.map((entry) => origin + entryUrl(entry));
  data.set('text/uri-list', links.join('\r\n'));
  data.set('text/plain', links.join('\n'));
  const only = entries.length === 1 ? entries[0] : undefined;
  if (only && !only.isDir) data.set('DownloadURL', `application/octet-stream:${only.name.replace(/:/g, ' ')}:${origin}${downloadUrl(only.path)}`);
  return data;
}

export function startDrag(entries: readonly FileEntry[], event: DragEvent): void {
  const transfer = event.dataTransfer;
  if (!transfer) return;
  for (const [type, value] of dragData(entries)) transfer.setData(type, value);
  transfer.effectAllowed = 'copyMove';
}

/** Whether a drag carries Files entries (readable only on drop; the type shows while dragging). */
export function isEntryDrag(event: DragEvent): boolean {
  return [...(event.dataTransfer?.types ?? [])].includes(PATHS_TYPE);
}

/** The dragged paths, on drop. */
export function droppedPaths(event: DragEvent): string[] {
  try {
    const value: unknown = JSON.parse(event.dataTransfer?.getData(PATHS_TYPE) || '[]');
    return Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

/** Copy when Ctrl (Windows, Linux) or Alt/Option (macOS) is held; move otherwise. */
export function dropKind(event: DragEvent): 'move' | 'copy' {
  return event.ctrlKey || event.altKey ? 'copy' : 'move';
}
