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
  return { at: skipBlocks(bytes, i + 1), delay: frame ? delay || 10 : 0, frame };
}

function skipImage(bytes: Uint8Array, i: number): number {
  if (i + 9 > bytes.length) return bytes.length;
  const packed = bytes[i + 8] ?? 0;
  let next = i + 9;
  if (packed & 0x80) next += 3 * 2 ** ((packed & 7) + 1);
  if (next >= bytes.length) return bytes.length;
  return skipBlocks(bytes, next + 1);
}

/** One loop in milliseconds, or 0 when the bytes are not a GIF. */
export function gifDurationMs(bytes: Uint8Array): number {
  if (bytes.length < 13 || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46) return 0;
  let i = 13;
  const flags = bytes[10] ?? 0;
  if (flags & 0x80) i += 3 * 2 ** ((flags & 7) + 1);
  let cs = 0;
  let frames = 0;
  while (i < bytes.length) {
    const sep = bytes[i];
    i += 1;
    if (sep === 0x3b) break;
    if (sep === 0x21) {
      const block = controlDelay(bytes, i);
      i = block.at;
      if (block.frame) {
        cs += block.delay;
        frames += 1;
      }
      continue;
    }
    if (sep !== 0x2c) break;
    i = skipImage(bytes, i);
  }
  return frames ? cs * 10 : 0;
}

/** How long to let the animation run: three loops, or the fallback when the file could not be read. */
export function gifRunMs(loopMs: number): number {
  return (loopMs > 0 ? loopMs : GIF_FALLBACK_LOOP_MS) * GIF_LOOPS;
}

/** One loop of the file at `src`, or 0 when it can't be read. */
export async function loadGifLoopMs(src: string, signal: AbortSignal): Promise<number> {
  try {
    const blob = await media.get<Blob>(src, { expect: 'blob', signal, timeoutMs: 15_000 });
    return gifDurationMs(new Uint8Array(await blob.arrayBuffer()));
  } catch {
    return 0;
  }
}
