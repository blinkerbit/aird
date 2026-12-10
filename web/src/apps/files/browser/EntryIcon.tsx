// An entry's picture: a thumbnail for photos (made on the server, cached by the
// browser), otherwise an icon for its kind.
import { useState } from 'preact/hooks';
import { Icon } from '@kit/icons';
import { fileIcon } from '@lib/files';
import { previewOf, extensionOf } from '../data/kinds';
import type { FileEntry } from '../data/types';

/** Where a photo's thumbnail is read from; `size` is its longest side in pixels. */
export function thumbUrl(entry: FileEntry, size: number): string | null {
  // SVG is never drawn on the server (it can hold scripts): it keeps its icon.
  if (entry.isDir || previewOf(entry.name) !== 'image' || extensionOf(entry.name) === 'svg') return null;
  const query = new URLSearchParams({ path: entry.path, size: String(size), v: String(Math.round(entry.modified / 1000)) });
  return `/api/file-thumbs?${query.toString()}`;
}

export function entryIconName(entry: FileEntry): string {
  if (entry.isDir) return 'folder';
  const kind = previewOf(entry.name);
  if (kind === 'video') return 'film';
  if (kind === 'audio') return 'music';
  return fileIcon('', entry.name);
}

export interface EntryIconProps {
  readonly entry: FileEntry;
  /** Icon size in pixels; the thumbnail fills the box the CSS gives it. */
  readonly size?: number;
  /** Ask for a thumbnail this big (its longest side); 0 for icons only. */
  readonly thumb?: number;
  readonly class?: string;
}

export function EntryIcon({ entry, size = 20, thumb = 0, class: className }: Readonly<EntryIconProps>) {
  const [failed, setFailed] = useState(false);
  const url = thumb && !failed ? thumbUrl(entry, thumb) : null;
  return (
    <span class={`files-entry-icon ${className ?? ''}`} data-kind={entry.isDir ? 'folder' : previewOf(entry.name)}>
      {url ? (
        <img src={url} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
      ) : (
        <Icon name={entryIconName(entry)} size={size} />
      )}
    </span>
  );
}
