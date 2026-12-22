// Photos made on the device before they are encrypted (docs/e2ee-api.md §2.4):
// thumbnails of at most 320 px, and cleaned photos for blinks: turned upright
// (createImageBitmap with imageOrientation 'from-image'), no metadata (drawing
// to a canvas and encoding again drops EXIF and location), at most `longSide`.
// WebP where the browser really encodes it (Safari hands back PNG when asked
// for WebP), JPEG otherwise.

export const THUMB_PX = 320;
const QUALITY = 0.85;

type Canvas = HTMLCanvasElement | OffscreenCanvas;

type Context2d = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** getContext('2d') on either canvas (narrowed first: the union's overloads don't resolve). */
function context2d(canvas: Canvas): Context2d | null {
  if ('convertToBlob' in canvas) return canvas.getContext('2d');
  return canvas.getContext('2d');
}

function canvasOf(width: number, height: number): Canvas | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function encode(canvas: Canvas, type: string, quality: number): Promise<Blob | null> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality }).catch(() => null);
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

let webp: Promise<boolean> | null = null;

/** Whether this browser's canvas really encodes WebP (checked once). */
export function canEncodeWebp(): Promise<boolean> {
  webp ??= (async () => {
    const canvas = canvasOf(2, 2);
    if (!canvas) return false;
    const blob = await encode(canvas, 'image/webp', QUALITY);
    return blob?.type === 'image/webp';
  })().catch(() => false);
  return webp;
}

function fit(width: number, height: number, longSide: number): { width: number; height: number } {
  const scale = Math.min(1, longSide / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function redraw(file: Blob, longSide: number): Promise<Blob | null> {
  if (typeof createImageBitmap !== 'function') return null;
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return null;
  }
  try {
    const size = fit(bitmap.width, bitmap.height, longSide);
    const canvas = canvasOf(size.width, size.height);
    const context = canvas ? context2d(canvas) : null;
    if (!canvas || !context) return null;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    const type = (await canEncodeWebp()) ? 'image/webp' : 'image/jpeg';
    return await encode(canvas, type, QUALITY);
  } finally {
    bitmap.close();
  }
}

/** A thumbnail of at most 320 px, or null when the file isn't a picture this browser can draw. */
export async function makeThumb(file: Blob): Promise<Blob | null> {
  if (file.type && !file.type.startsWith('image/')) return null;
  return redraw(file, THUMB_PX);
}

/** The photo upright, without metadata, at most `longSide` px. Throws when it can't be drawn (never sends the original). */
export async function cleanPhoto(file: Blob, longSide: number): Promise<Blob> {
  const cleaned = await redraw(file, Math.max(1, Math.floor(longSide)));
  if (!cleaned) throw new Error('e2ee: this picture could not be read');
  return cleaned;
}
