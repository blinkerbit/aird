// Files wherever they show: sizes for people, an icon for each kind of file,
// and paths in Aird's Files (relative to the person's top folder,
// '/'-separated, '' being the top itself).

/** A size for people: 512 B, 1.5 KB, 23 MB. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const kinds: readonly (readonly [icon: string, mime: RegExp, extensions: ReadonlySet<string>])[] = [
  ['image', /^image\//, new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'bmp', 'svg', 'tif', 'tiff', 'ico'])],
  ['film', /^video\//, new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'mpg', 'mpeg', '3gp'])],
  ['music', /^audio\//, new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'wma'])],
  ['file-text', /^application\/pdf$/, new Set(['pdf'])],
  ['file-archive', /zip|compressed|x-tar|gzip|x-7z|rar/, new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst'])],
  ['file-spreadsheet', /spreadsheet|excel|csv/, new Set(['xls', 'xlsx', 'ods', 'csv', 'tsv'])],
  ['presentation', /presentation|powerpoint/, new Set(['ppt', 'pptx', 'odp', 'key'])],
  ['calendar', /calendar/, new Set(['ics'])],
  ['contact', /vcard/, new Set(['vcf'])],
];

/** The icon for a file: by its MIME type when known, otherwise by its name's extension. */
export function fileIcon(type: string, name: string): string {
  const mime = type.toLowerCase();
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return kinds.find(([, pattern, extensions]) => pattern.test(mime) || extensions.has(extension))?.[0] ?? 'file';
}

/** `name` inside `folder` ('' is the top). */
export function joinPath(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name;
}

/** The folder a path is in ('' for something at the top). */
export function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

/** A path made safe for a URL, part by part: 'Work/Q1 notes' → 'Work/Q1%20notes'. */
export function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}
