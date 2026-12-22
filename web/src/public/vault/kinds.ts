// How the guest page may show a decrypted file. Never as HTML or SVG: a blob:
// URL runs as this site, so only kinds the browser shows inertly, each given a
// fixed type here (never the sender's), and text as text.
export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'text';

const EXTENSIONS: ReadonlyArray<readonly [PreviewKind, ReadonlySet<string>]> = [
  ['image', new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp'])],
  ['video', new Set(['mp4', 'webm', 'm4v', 'mov', 'ogv'])],
  ['audio', new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac'])],
  ['pdf', new Set(['pdf'])],
  ['text', new Set(['txt', 'md', 'log', 'csv', 'tsv', 'json', 'yml', 'yaml', 'toml', 'ini', 'py', 'js', 'ts', 'tsx', 'jsx', 'css', 'go', 'rs', 'java', 'c', 'h', 'cpp', 'sh', 'sql', 'xml'])],
];

const SAFE_TYPE: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  pdf: 'application/pdf',
};

const FALLBACK_TYPE: Readonly<Record<Exclude<PreviewKind, 'text'>, string>> = {
  image: 'image/png',
  video: 'video/mp4',
  audio: 'audio/mpeg',
  pdf: 'application/pdf',
};

/** Largest file decrypted into the page to show (video, audio, pictures, PDF); bigger ones download. */
export const SHOW_MAX_BYTES = 300 * 1024 * 1024;
/** Text shows its first megabyte. */
export const TEXT_MAX_BYTES = 1024 * 1024;

function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** How the page can show a file, or null (download only). */
export function previewKind(name: string, type: string): PreviewKind | null {
  const ext = extension(name);
  const byName = EXTENSIONS.find(([, list]) => list.has(ext))?.[0];
  if (byName) return byName;
  const mime = type.toLowerCase();
  if (/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return 'image';
  if (/^video\/(mp4|webm|ogg|quicktime)$/.test(mime)) return 'video';
  if (/^audio\//.test(mime)) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/csv' || mime === 'application/json') return 'text';
  return null;
}

/** The blob type to show a file with: fixed by kind, never what the sender wrote. */
export function safeType(kind: PreviewKind, name: string, type: string): string {
  if (kind === 'text') return 'text/plain';
  const known = SAFE_TYPE[extension(name)];
  if (known) return known;
  const mime = type.toLowerCase();
  if (kind === 'image' && /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(mime)) return mime;
  if (kind === 'video' && /^video\/(mp4|webm|ogg|quicktime)$/.test(mime)) return mime;
  if (kind === 'audio' && /^audio\/[a-z0-9.+-]+$/.test(mime)) return mime;
  return FALLBACK_TYPE[kind];
}
