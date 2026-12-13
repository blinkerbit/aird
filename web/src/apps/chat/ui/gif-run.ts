/** How long one pass of a GIF lasts, from its frame delays. A GIF plays three times, then holds. */
import { createHttp } from '@engine';

export const GIF_LOOPS = 3;
export const GIF_FALLBACK_LOOP_MS = 2800;

const media = createHttp({ xsrf: () => '' });

function skipBlocks(bytes: Uint8Array, i: number): number {
  while (i < bytes.length) {
    const size = bytes[i];
    i += 1;
    if (!size) break;
    i += size;
  }
  return i;
}

function controlDelay(bytes: Uint8Array, i: number): { readonly at: number; readonly delay: number; readonly frame: boolean } {
  const label = bytes[i];
  const frame = label === 0xf9 && bytes[i + 1] === 4;
  const delay = frame ? (bytes[i + 3] ?? 0) | ((bytes[i + 4] ?? 0) << 8) : 0;
  // Browsers show a frame of 0 or 1 hundredths for a tenth of a second.
  return { at: skipBlocks(bytes, i + 1), delay: frame && delay <= 1 ? 10 : delay, frame };
}

function skipImage(bytes: Uint8Array, i: number): number {
  if (i + 9 > bytes.length) return bytes.length;
  const packed = bytes[i + 8] ?? 0;
  let next = i + 9;
  if (packed & 0x80) next += 3 * 2 ** ((packed & 7) + 1);
  if (next >= bytes.length) return bytes.length;
  return skipBlocks(bytes, next + 1);
}

/** How long each frame shows, in milliseconds; none when the bytes are not a GIF. */
export function gifDelays(bytes: Uint8Array): number[] {
  const delays: number[] = [];
  if (bytes.length < 13 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) return delays;
  let i = 13;
  const flags = bytes[10] ?? 0;
  if (flags & 0x80) i += 3 * 2 ** ((flags & 7) + 1);
  while (i < bytes.length) {
    const sep = bytes[i];
    i += 1;
    if (sep === 0x3b) break;
    if (sep === 0x21) {
      const block = controlDelay(bytes, i);
      i = block.at;
      if (block.frame) delays.push(block.delay * 10);
      continue;
    }
    if (sep !== 0x2c) break;
    i = skipImage(bytes, i);
  }
  return delays;
}

/** One loop in milliseconds, or 0 when the bytes are not a GIF. */
export function gifDurationMs(bytes: Uint8Array): number {
  return gifDelays(bytes).reduce((sum, delay) => sum + delay, 0);
}

/** The frame on screen this long after the start. */
export function gifFrameAt(delays: readonly number[], elapsedMs: number): number {
  const loop = delays.reduce((sum, delay) => sum + delay, 0);
  if (!loop) return 0;
  let left = Math.max(0, elapsedMs) % loop;
  for (const [index, delay] of delays.entries()) {
    if (left < delay) return index;
    left -= delay;
  }
  return delays.length - 1;
}

/** How long to let the animation run: three loops, or the fallback when the file could not be read. */
export function gifRunMs(loopMs: number): number {
  return (loopMs > 0 ? loopMs : GIF_FALLBACK_LOOP_MS) * GIF_LOOPS;
}

export interface GifFile {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly delays: readonly number[];
}

/** The file at `src` (from the browser's cache: the picture has just loaded it), or null when it can't be read. */
export async function loadGif(src: string, signal: AbortSignal): Promise<GifFile | null> {
  try {
    const blob = await media.get<Blob>(src, { expect: 'blob', signal, timeoutMs: 15_000, cache: 'force-cache' });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const delays = gifDelays(bytes);
    return delays.length ? { bytes, delays } : null;
  } catch {
    return null;
  }
}

type Still = CanvasImageSource & { close(): void };
type Decoder = new (init: { data: BufferSource; type: string }) => {
  decode(options: { frameIndex: number }): Promise<{ readonly image: Still }>;
  close(): void;
};

/**
 * One frame of the GIF, or null where the browser can't decode it (Safari).
 * Drawing the <img> itself always gives the first frame, whatever is on screen.
 */
export async function gifStill(file: GifFile, frameIndex: number): Promise<Still | null> {
  const Reader = (globalThis as { ImageDecoder?: Decoder }).ImageDecoder;
  if (!Reader) return null;
  let decoder: InstanceType<Decoder> | null = null;
  try {
    decoder = new Reader({ data: file.bytes, type: 'image/gif' });
    return (await decoder.decode({ frameIndex })).image;
  } catch {
    return null;
  } finally {
    decoder?.close();
  }
}
