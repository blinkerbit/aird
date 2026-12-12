// Files from a paste (and pictures from a drop), as the old chat page found
// them: clipboard files, pasted images (also inline data: images in pasted
// HTML, not SVG), generic names renamed screenshot.<ext>, GIFs recognised from
// their bytes.
const INLINE_IMAGE_MAX = 28 * 1024 * 1024;
const GENERIC_NAME = /^(?:image|blob|clipboard|untitled)?\.?[a-z0-9]*$/i;

const EXT_BY_TYPE: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

async function isGifBytes(file: Blob): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    return head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38;
  } catch {
    return false;
  }
}

/** Give pasted images a useful name and the right type. */
export async function tidyImage(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) return file;
  const gif = file.type !== 'image/gif' && (await isGifBytes(file));
  const type = gif ? 'image/gif' : file.type;
  const generic = !file.name || (GENERIC_NAME.test(file.name) && !file.name.includes(' '));
  if (!gif && !generic) return file;
  const ext = EXT_BY_TYPE[type] ?? 'png';
  const base = generic ? 'screenshot' : file.name.replace(/\.[^.]*$/, '');
  return new File([file], `${base}.${ext}`, { type, lastModified: file.lastModified });
}

function dataUrlFile(src: string, at: number): File | null {
  const comma = src.indexOf(',');
  if (!src.startsWith('data:image/') || comma < 0) return null;
  const head = src.slice(5, comma);
  const type = head.split(';')[0] ?? '';
  if (!type || type.includes('svg') || !head.endsWith(';base64')) return null;
  const payload = src.slice(comma + 1);
  if (payload.length * 0.75 > INLINE_IMAGE_MAX) return null;
  try {
    const bin = atob(payload);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], `screenshot-${at + 1}.${EXT_BY_TYPE[type] ?? 'png'}`, { type });
  } catch {
    return null;
  }
}

function inlineImages(html: string): File[] {
  if (!html.includes('<img')) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [...doc.querySelectorAll('img')].map((img, at) => dataUrlFile(img.getAttribute('src') ?? '', at)).filter((f): f is File => f !== null);
}

/** Whether pasted HTML has text of its own (an Excel or Word copy, not just a picture). */
function htmlHasText(html: string): boolean {
  if (!html.trim()) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent ?? '').trim() !== '';
}

/**
 * What a paste carries: files, inline images inside pasted HTML, or just text.
 * Excel and Word copies carry a picture of themselves too: their HTML (the
 * table, the text) is what was meant, so they paste as text.
 */
export function pasteKind(data: DataTransfer | null): 'files' | 'inline' | null {
  if (!data) return null;
  const html = data.getData('text/html');
  if (data.files.length) return htmlHasText(html) ? null : 'files';
  return html.includes('<img') && html.includes('data:image/') ? 'inline' : null;
}

/** Files a paste should attach, or null to let the text paste normally. */
export async function pastedFiles(data: DataTransfer | null): Promise<File[] | null> {
  if (!data) return null;
  const files = [...data.files];
  if (files.length) return Promise.all(files.map(tidyImage));
  const images = inlineImages(data.getData('text/html'));
  return images.length ? images : null;
}
