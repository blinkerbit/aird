// Recording a video blink with the camera (getUserMedia + MediaRecorder).
// Stops by itself at 60 s; the camera is let go as soon as it stops.
import { useEffect, useRef, useState } from 'preact/hooks';
import { recordingType, VIDEO_MAX_SECONDS } from '../data/media';

export interface Recorder {
  /** The live camera while recording, else null. */
  readonly stream: MediaStream | null;
  /** Seconds recorded so far. */
  readonly elapsed: number;
  /** Ask for the camera and start. False when there is no camera or it was refused. */
  readonly start: () => Promise<boolean>;
  /** Stop and hand the clip over. */
  readonly stop: () => void;
  /** Stop and throw the clip away. */
  readonly cancel: () => void;
}

interface Running {
  readonly stream: MediaStream;
  readonly recorder: MediaRecorder;
  readonly startedAt: number;
}

/** `onClip(clip, seconds)` gets each finished recording. */
export function useRecorder(onClip: (clip: Blob, seconds: number) => void): Recorder {
  const [running, setRunning] = useState<Running | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const take = useRef(onClip);
  take.current = onClip;

  useEffect(() => () => running?.stream.getTracks().forEach((track) => track.stop()), [running]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      const seconds = (Date.now() - running.startedAt) / 1000;
      setElapsed(seconds);
      if (seconds >= VIDEO_MAX_SECONDS && running.recorder.state !== 'inactive') running.recorder.stop();
    }, 200);
    return () => clearInterval(timer);
  }, [running]);

  const start = async (): Promise<boolean> => {
    const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    if (!media?.getUserMedia || typeof MediaRecorder === 'undefined') return false;
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
    } catch {
      return false;
    }
    const type = recordingType((candidate) => MediaRecorder.isTypeSupported(candidate));
    const recorder = new MediaRecorder(stream, { videoBitsPerSecond: 2_500_000, ...(type ? { mimeType: type } : {}) });
    const chunks: Blob[] = [];
    const startedAt = Date.now();
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.onstop = () => {
      const seconds = Math.min(VIDEO_MAX_SECONDS, (Date.now() - startedAt) / 1000);
      const clipType = (recorder.mimeType || type || 'video/webm').split(';')[0] ?? 'video/webm';
      stream.getTracks().forEach((track) => track.stop());
      setRunning(null);
      take.current(new Blob(chunks, { type: clipType }), seconds);
    };
    recorder.start(1000);
    setElapsed(0);
    setRunning({ stream, recorder, startedAt });
    return true;
  };

  return {
    stream: running?.stream ?? null,
    elapsed,
    start,
    stop: () => {
      if (running && running.recorder.state !== 'inactive') running.recorder.stop();
    },
    cancel: () => {
      if (!running) return;
      running.recorder.onstop = null;
      if (running.recorder.state !== 'inactive') running.recorder.stop();
      running.stream.getTracks().forEach((track) => track.stop());
      setRunning(null);
    },
  };
}
