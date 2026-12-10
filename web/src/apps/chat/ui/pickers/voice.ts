// Voice message rules kept from the old page, so the files look the same to
// everything that reads them: recording format, file name, clock and levels.

/** Formats asked of MediaRecorder, best first. */
export const VOICE_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'] as const;

interface RecorderClass {
  isTypeSupported?: (type: string) => boolean;
}

/** The first format this browser can record, or '' to let it choose. */
export function pickVoiceMime(
  recorder: RecorderClass | undefined = (globalThis as { MediaRecorder?: RecorderClass }).MediaRecorder,
): string {
  if (!recorder?.isTypeSupported) return '';
  return VOICE_MIME_TYPES.find((type) => recorder.isTypeSupported?.(type) === true) ?? '';
}

export function voiceExtForMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes('mp4')) return 'm4a';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return 'webm';
}

/** The plain audio type to play a recording back with (no codecs part). */
export function playableVoiceType(mime: string): string {
  const base = (mime || 'audio/webm').split(';')[0]?.trim().toLowerCase() ?? '';
  return base.startsWith('audio/') ? base : 'audio/webm';
}

/** voice_<timestamp>.<ext>, the name other screens recognise as a voice message. */
export function voiceFileName(mime: string, now: number = Date.now()): string {
  return `voice_${now}.${voiceExtForMime(mime)}`;
}

/** m:ss */
export function formatVoiceClock(seconds: number): string {
  const n = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

/** Loudness, 0 to 1, of `count` bars from analyser time-domain bytes (128 is silence). */
export function barLevels(data: Uint8Array, count: number): number[] {
  const step = data.length / count;
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor(i * step);
    const to = Math.min(data.length, Math.max(from + 1, Math.floor((i + 1) * step)));
    let peak = 0;
    for (let j = from; j < to; j += 1) peak = Math.max(peak, Math.abs((data[j] ?? 128) - 128));
    return Math.min(1, peak / 18);
  });
}

/** `count` bars from a recording's loudness samples (each the peak of its slice); even bars without samples. */
export function resampleLevels(samples: readonly number[], count: number): number[] {
  if (!samples.length) return Array.from({ length: count }, () => 0.28);
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i * samples.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * samples.length) / count));
    let peak = 0;
    for (let j = from; j < to; j += 1) peak = Math.max(peak, samples[j] ?? 0);
    return Math.min(1, peak);
  });
}

/** True when an upload was stopped on purpose: an abort, or an error marked `stopped` as on the old page. */
export function wasStopped(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { name?: unknown; code?: unknown; stopped?: unknown };
  return e.name === 'AbortError' || e.code === 'aborted' || e.stopped === true;
}
