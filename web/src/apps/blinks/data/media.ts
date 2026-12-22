// What a blink may hold, checked before anything is sent (the server checks
// again), and the browser work for videos: length and a poster frame.

export const TEXT_MAX = 300;
export const CAPTION_MAX = 200;
export const BG_COUNT = 8;
export const FONT_COUNT = 3;
const MB = 1024 * 1024;
export const PHOTO_MAX_BYTES = 15 * MB;
export const VIDEO_MAX_BYTES = 60 * MB;
export const VIDEO_MAX_SECONDS = 60;
export const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/avif'] as const;
export const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;

export type Problem = 'empty' | 'too_long' | 'too_large' | 'bad_type' | 'too_long_video';

/** Characters as the server counts them (code points). */
export function length(text: string): number {
  return [...text].length;
}

export function checkText(text: string): Problem | null {
  if (!text.trim()) return 'empty';
  return length(text) > TEXT_MAX ? 'too_long' : null;
}

export function checkCaption(caption: string): Problem | null {
  return length(caption.trim()) > CAPTION_MAX ? 'too_long' : null;
}

const baseType = (type: string) => type.split(';')[0]?.trim().toLowerCase() ?? '';

export function checkPhoto(file: Blob): Problem | null {
  const type = baseType(file.type);
  if (type && !type.startsWith('image/')) return 'bad_type';
  return file.size > PHOTO_MAX_BYTES ? 'too_large' : null;
}

export function checkVideo(file: Blob, seconds: number | null): Problem | null {
  const type = baseType(file.type);
  if (type && !(VIDEO_TYPES as readonly string[]).includes(type)) return 'bad_type';
  if (file.size > VIDEO_MAX_BYTES) return 'too_large';
  if (seconds !== null && (!Number.isFinite(seconds) || seconds > VIDEO_MAX_SECONDS)) return 'too_long_video';
  return null;
}

export interface VideoFacts {
  readonly seconds: number;
  readonly width: number;
  readonly height: number;
  /** A JPEG still from early in the video. */
  readonly poster: Blob;
}

function once(target: EventTarget, names: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      done();
      reject(new Error('timeout'));
    }, timeoutMs);
    const handlers = names.map((name) => {
      const handler = () => {
        done();
        if (name === 'error') reject(new Error('unreadable'));
        else resolve(name);
      };
      target.addEventListener(name, handler);
      return [name, handler] as const;
    });
    const done = () => {
      clearTimeout(timer);
      for (const [name, handler] of handlers) target.removeEventListener(name, handler);
    };
  });
}

/** Reads a video's length and makes its poster frame (a canvas still, JPEG). Rejects when the browser can't play it. */
export async function probeVideo(file: Blob, knownSeconds?: number): Promise<VideoFacts> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.src = url;
  try {
    await once(video, ['loadedmetadata', 'error'], 15_000);
    let seconds = video.duration;
    if (!Number.isFinite(seconds)) {
      // Recorded WebM often has no length in its header until the end is read.
      video.currentTime = Number.MAX_SAFE_INTEGER;
      await once(video, ['durationchange', 'seeked', 'error'], 15_000).catch(() => 'timeout');
      seconds = Number.isFinite(video.duration) ? video.duration : (knownSeconds ?? Number.NaN);
    }
    if (knownSeconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) seconds = knownSeconds;
    video.currentTime = Math.min(0.5, Number.isFinite(seconds) ? seconds / 2 : 0);
    await once(video, ['seeked', 'error'], 15_000);
    const width = video.videoWidth || 720;
    const height = video.videoHeight || 1280;
    const scale = Math.min(1, 1080 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const poster = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no poster'))), 'image/jpeg', 0.85);
    });
    return { seconds, width, height, poster };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** The MediaRecorder type this browser records best (MP4 where it can, else WebM). */
export function recordingType(supports: (type: string) => boolean): string {
  const choices = ['video/mp4;codecs=avc1,mp4a', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return choices.find((type) => supports(type)) ?? '';
}

/** How long, as the viewer's clock shows it ("0:42"). */
export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}
