// Kinds of files: what the type filter groups them into, and how a file can be
// shown in the page (text, picture, film, sound, PDF), all from the name alone
// so a listing never waits on the server.

/** Camera RAW: the server sends the JPEG inside it when asked for the file's bytes. */
const CAMERA_RAW = ['dng', 'cr2', 'nef', 'arw', 'orf', 'rw2', 'raf', 'raw'];

export type Category = 'documents' | 'images' | 'videos' | 'audio' | 'archives' | 'code';

export const CATEGORIES: readonly Category[] = ['documents', 'images', 'videos', 'audio', 'archives', 'code'];

/** The old page's groups, each a little wider (heic, m4a, ts, …). */
const BY_CATEGORY: Readonly<Record<Category, ReadonlySet<string>>> = {
  documents: new Set(['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'md', 'markdown', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp', 'pages', 'numbers', 'key', 'epub']),
  images: new Set(['jpg', 'jpeg', 'png', 'gif', 'bmp', 'svg', 'webp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'ico', ...CAMERA_RAW]),
  videos: new Set(['mp4', 'm4v', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm', 'mpg', 'mpeg', '3gp']),
  audio: new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'oga', 'opus', 'm4a', 'wma']),
  archives: new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst']),
  code: new Set([
    'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'html', 'htm', 'css', 'scss', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'go', 'rs', 'rb', 'php',
    'swift', 'sh', 'bash', 'zsh', 'ps1', 'sql', 'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'conf', 'lua', 'r', 'pl', 'dart', 'vue', 'svelte',
  ]),
};

/** Text the page can show and the editor can open, beyond the code above. */
const TEXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'env', 'cfg', 'properties', 'gitignore', 'dockerfile', 'makefile', 'srt', 'vtt', 'tex', 'rst', 'adoc', 'diff', 'patch', 'ics', 'vcf']);
/** Names with no extension that are text all the same. */
const TEXT_NAMES = new Set(['readme', 'license', 'licence', 'makefile', 'dockerfile', 'changelog', 'authors', 'notice', 'todo', 'procfile']);
/**
 * Pictures the viewer tries to draw: what browsers draw, camera RAW (the
 * server sends its JPEG), and heic/tiff, which Safari draws; where the browser
 * cannot, the viewer says so and offers the download.
 */
const IMAGE = new Set(['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'gif', 'bmp', 'svg', 'webp', 'avif', 'ico', 'heic', 'heif', 'tif', 'tiff', ...CAMERA_RAW]);
const VIDEO = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const AUDIO = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'oga', 'opus', 'm4a']);

/** 'pdf' for 'Q3 plan.PDF'; '' when there is none ('.bashrc' counts as a name, not an extension). */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function categoryOf(name: string): Category | null {
  const extension = extensionOf(name);
  if (!extension) return null;
  return CATEGORIES.find((category) => BY_CATEGORY[category].has(extension)) ?? null;
}

/** How the page shows a file. */
export type Preview = 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'none';

export function previewOf(name: string): Preview {
  const extension = extensionOf(name);
  if (!extension) return TEXT_NAMES.has(name.toLowerCase()) || name.startsWith('.') ? 'text' : 'none';
  if (extension === 'pdf') return 'pdf';
  if (IMAGE.has(extension)) return 'image';
  if (VIDEO.has(extension)) return 'video';
  if (AUDIO.has(extension)) return 'audio';
  if (TEXT.has(extension) || (BY_CATEGORY.code.has(extension) && extension !== 'svg')) return 'text';
  return 'none';
}

/** Whether the editor opens it (text the page can show). */
export function isEditable(name: string): boolean {
  return previewOf(name) === 'text';
}

/** Pictures, films and sounds: the viewer steps through these in a folder. */
export function isMedia(name: string): boolean {
  const preview = previewOf(name);
  return preview === 'image' || preview === 'video' || preview === 'audio';
}

// -- The type filter ---------------------------------------------------------------

export interface TypeFilter {
  readonly categories: readonly Category[];
  /** Extensions without the dot: 'heic'. */
  readonly extensions: readonly string[];
}

export const NO_FILTER: TypeFilter = { categories: [], extensions: [] };

const EXTENSION_RE = /^[a-z0-9]{1,16}$/;

/** '.heic, psd  .RAW' → ['heic', 'psd', 'raw']; anything else is dropped. */
export function parseExtensions(text: string): string[] {
  const found = text
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase().replace(/^\./, ''))
    .filter((part) => EXTENSION_RE.test(part));
  return [...new Set(found)];
}

export function isFiltering(filter: TypeFilter): boolean {
  return filter.categories.length > 0 || filter.extensions.length > 0;
}

/** Folders always pass, so the person can keep walking down. */
export function passes(filter: TypeFilter, entry: { readonly isDir: boolean; readonly name: string }): boolean {
  if (entry.isDir || !isFiltering(filter)) return true;
  const extension = extensionOf(entry.name);
  if (filter.extensions.includes(extension)) return true;
  return filter.categories.some((category) => BY_CATEGORY[category].has(extension));
}

/** The filter as the old page's URL had it: ?type=images,videos&ext=.heic. */
export function filterFromQuery(type: string | undefined, ext: string | undefined): TypeFilter {
  const categories = (type ?? '').split(',').filter((name): name is Category => (CATEGORIES as readonly string[]).includes(name));
  return { categories: [...new Set(categories)], extensions: parseExtensions(ext ?? '') };
}

export function filterToQuery(filter: TypeFilter): { type?: string; ext?: string } {
  return {
    ...(filter.categories.length ? { type: filter.categories.join(',') } : {}),
    ...(filter.extensions.length ? { ext: filter.extensions.map((extension) => `.${extension}`).join(',') } : {}),
  };
}

export function toggleCategory(filter: TypeFilter, category: Category): TypeFilter {
  const on = filter.categories.includes(category);
  return { ...filter, categories: on ? filter.categories.filter((item) => item !== category) : [...filter.categories, category] };
}
