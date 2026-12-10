// Records a voice message in the composer: it starts as it opens, shows a
// timer and the microphone's level, then a preview to play back before
// sending. Formats, file names and messages are the old page's, so the file is
// treated the same everywhere.
import type { JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Pause, Play, Square } from 'lucide';
import { Button, IconButton } from '@kit/button';
import { Icon, registerIcons } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@shell';
import { errorText } from './errors';
import {
  barLevels,
  formatVoiceClock,
  pickVoiceMime,
  playableVoiceType,
  resampleLevels,
  voiceFileName,
  wasStopped,
} from './voice';

registerIcons({ play: Play, pause: Pause, square: Square });

export interface VoiceRecorderProps {
  /**
   * Upload the recording (voice_<timestamp>.<ext>). When the person stops the
   * upload, reject with an AbortError (or an error with code 'aborted', or one
   * marked `stopped`): the recorder goes back to the preview so it can be sent
   * again. Other rejections show their message and keep the preview.
   */
  onSend: (file: File) => Promise<void>;
  /** Close the recorder: after Cancel, Discard, Close (after an error), and once a send succeeds. */
  onCancel: () => void;
}

type Phase = 'starting' | 'recording' | 'stopping' | 'preview' | 'failed';

interface Clip {
  readonly blob: Blob;
  readonly mime: string;
  readonly url: string;
  readonly seconds: number;
  readonly levels: readonly number[];
}

interface Note {
  readonly text: string;
  readonly error: boolean;
}

const BARS = 24;
const BAR_IDS = Array.from({ length: BARS }, (_, i) => `bar${i}`);
const MAX_SAMPLES = 480;

interface MicDevices {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
}

function stopTracks(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

function audioContextClass(): typeof AudioContext | undefined {
  const g = globalThis as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
  return g.AudioContext ?? g.webkitAudioContext;
}

function paintLevels(host: HTMLElement | null, levels: readonly number[]): void {
  if (!host) return;
  [...host.children].forEach((bar, i) => {
    (bar as HTMLElement).style.setProperty('--level', String(levels[i] ?? 0));
  });
}

/** The microphone's level as bars while recording; keeps the loudness for the preview's waveform. */
function useMeter() {
  const bars = useRef<HTMLSpanElement>(null);
  const samples = useRef<number[]>([]);
  const context = useRef<AudioContext | null>(null);
  const frame = useRef(0);

  const stop = () => {
    if (frame.current) cancelAnimationFrame(frame.current);
    frame.current = 0;
    const ctx = context.current;
    context.current = null;
    ctx?.close().catch(() => {});
  };

  const start = (stream: MediaStream) => {
    stop();
    samples.current = [];
    const Ctor = audioContextClass();
    if (!Ctor) return;
    let ctx: AudioContext;
    try {
      ctx = new Ctor();
    } catch {
      return;
    }
    context.current = ctx;
    ctx.resume().catch(() => {});
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.55;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const draw = () => {
      if (context.current !== ctx) return;
      analyser.getByteTimeDomainData(data);
      const levels = barLevels(data, BARS);
      paintLevels(bars.current, levels);
      samples.current.push(Math.max(...levels));
      if (samples.current.length > MAX_SAMPLES) samples.current.shift();
      frame.current = requestAnimationFrame(draw);
    };
    frame.current = requestAnimationFrame(draw);
  };

  useEffect(() => stop, []);
  return { bars, samples, start, stop };
}

function finite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function Preview(
  props: Readonly<{
    clip: Clip;
    sending: boolean;
    note: Note | null;
    onNote: (note: Note | null) => void;
    onDiscard: () => void;
    onSend: () => Promise<void>;
    sendRef: { current: HTMLButtonElement | null };
  }>,
): JSX.Element {
  const { clip, sending, note, onNote, onDiscard, onSend, sendRef } = props;
  const player = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const total = Math.max(duration || clip.seconds, 0.1);
  const played = Math.round(Math.min(1, time / total) * clip.levels.length);

  useEffect(() => {
    if (sending) player.current?.pause();
  }, [sending]);

  const toggle = () => {
    const audio = player.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    Promise.resolve(audio.play()).catch(() => onNote({ text: t('chat.picker.voicePlayFailed'), error: true }));
  };

  const seek = (value: number) => {
    const audio = player.current;
    try {
      if (audio) audio.currentTime = value;
    } catch {
      // Not seekable yet; the slider still shows where it will start.
    }
    setTime(value);
  };

  const syncDuration = () => setDuration(finite(player.current?.duration ?? 0));

  return (
    <div class="chat-voice chat-voice-preview">
      <IconButton icon="trash" label={t('chat.picker.voiceDiscard')} disabled={sending} onClick={onDiscard} />
      <IconButton
        icon={playing ? 'pause' : 'play'}
        label={playing ? t('chat.picker.voicePause') : t('chat.picker.voicePlay')}
        onClick={toggle}
      />
      <span class="chat-voice-wave">
        <span class="chat-voice-bars" aria-hidden="true">
          {BAR_IDS.map((id, i) => (
            <i key={id} style={`--level:${clip.levels[i] ?? 0}`} data-played={i < played ? '' : undefined} />
          ))}
        </span>
        <input
          type="range"
          class="chat-voice-seek"
          min={0}
          max={total}
          step={0.1}
          value={Math.min(time, total)}
          aria-label={t('chat.picker.voiceSeek')}
          aria-valuetext={`${formatVoiceClock(time)} / ${formatVoiceClock(total)}`}
          onInput={(event) => seek(Number(event.currentTarget.value))}
        />
      </span>
      <span class="chat-voice-clock">
        {formatVoiceClock(time)} / {formatVoiceClock(total)}
      </span>
      <Button ref={sendRef} variant="primary" size="sm" icon="send" onClick={onSend}>
        {t('chat.picker.voiceSend')}
      </Button>
      {note ? (
        <p role={note.error ? 'alert' : 'status'} class={note.error ? 'chat-voice-note text-fg-error' : 'chat-voice-note'}>
          {note.text}
        </p>
      ) : null}
      <audio
        ref={player}
        src={clip.url}
        preload="metadata"
        class="hidden"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setTime(0);
        }}
        onTimeUpdate={() => setTime(player.current?.currentTime ?? 0)}
        onLoadedMetadata={syncDuration}
        onDurationChange={syncDuration}
      />
    </div>
  );
}

export function VoiceRecorder({ onSend, onCancel }: Readonly<VoiceRecorderProps>): JSX.Element {
  const [phase, setPhase] = useState<Phase>('starting');
  const [error, setError] = useState('');
  const [note, setNote] = useState<Note | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [clip, setClip] = useState<Clip | null>(null);
  const [sending, setSending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const meter = useMeter();
  const epoch = useRef(0);
  const mounted = useRef(true);
  const live = useRef<{ stream: MediaStream | null; recorder: MediaRecorder | null; startedAt: number }>({
    stream: null,
    recorder: null,
    startedAt: 0,
  });
  const stopButton = useRef<HTMLButtonElement | null>(null);
  const sendButton = useRef<HTMLButtonElement | null>(null);
  const retryButton = useRef<HTMLButtonElement | null>(null);

  const teardown = () => {
    meter.stop();
    const { recorder, stream } = live.current;
    live.current = { ...live.current, stream: null, recorder: null };
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // Already stopped.
      }
    }
    stopTracks(stream);
  };

  const fail = (message: string) => {
    teardown();
    setError(message);
    setPhase('failed');
  };

  const finish = (chunks: readonly Blob[], mime: string) => {
    const seconds = (Date.now() - live.current.startedAt) / 1000;
    const levels = resampleLevels(meter.samples.current, BARS);
    teardown();
    const blob = new Blob([...chunks], { type: playableVoiceType(mime) });
    if (!blob.size) {
      fail(t('chat.picker.voiceEmpty'));
      return;
    }
    setClip({ blob, mime, url: URL.createObjectURL(blob), seconds, levels });
    setPhase('preview');
  };

  const begin = async (own: number) => {
    const devices = (navigator as { mediaDevices?: MicDevices }).mediaDevices;
    if (!devices?.getUserMedia || !('MediaRecorder' in globalThis)) {
      fail(t('chat.picker.voiceUnsupported'));
      return;
    }
    let stream: MediaStream;
    try {
      stream = await devices.getUserMedia({ audio: true });
    } catch {
      if (own === epoch.current) fail(t('chat.picker.voicePermission'));
      return;
    }
    if (own !== epoch.current) {
      stopTracks(stream);
      return;
    }
    const picked = pickVoiceMime();
    let recorder: MediaRecorder;
    try {
      recorder = picked ? new MediaRecorder(stream, { mimeType: picked }) : new MediaRecorder(stream);
    } catch {
      stopTracks(stream);
      fail(t('chat.picker.voiceStartFailed'));
      return;
    }
    const mime = recorder.mimeType || picked || 'audio/webm';
    const chunks: Blob[] = [];
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    recorder.addEventListener('stop', () => {
      if (own === epoch.current) finish(chunks, mime);
    });
    live.current = { stream, recorder, startedAt: Date.now() };
    recorder.start();
    setPhase('recording');
    meter.start(stream);
  };

  useEffect(() => {
    epoch.current += 1;
    const own = epoch.current;
    setPhase('starting');
    setError('');
    setNote(null);
    setClip(null);
    setElapsed(0);
    void begin(own);
    return () => {
      epoch.current += 1;
      teardown();
    };
  }, [attempt]);

  // Layout effects, so these clean-ups exist even if the recorder closes within a frame.
  useLayoutEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  useLayoutEffect(
    () => () => {
      if (clip) URL.revokeObjectURL(clip.url);
    },
    [clip],
  );

  useEffect(() => {
    if (phase !== 'recording') return;
    const tick = () => setElapsed((Date.now() - live.current.startedAt) / 1000);
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    if (phase === 'recording') stopButton.current?.focus();
    else if (phase === 'preview') sendButton.current?.focus();
    else if (phase === 'failed') retryButton.current?.focus();
  }, [phase]);

  const stop = () => {
    meter.stop();
    const recorder = live.current.recorder;
    if (!recorder || recorder.state === 'inactive') return;
    setPhase('stopping');
    try {
      recorder.stop();
    } catch {
      // Already stopped.
    }
  };

  const cancel = () => {
    epoch.current += 1;
    teardown();
    onCancel();
  };

  const send = async (): Promise<void> => {
    if (!clip || sending) return;
    const mime = clip.mime || clip.blob.type || 'audio/webm';
    const file = new File([clip.blob], voiceFileName(mime), { type: mime });
    setSending(true);
    setNote(null);
    try {
      await onSend(file);
    } catch (problem) {
      setSending(false);
      if (wasStopped(problem)) setNote({ text: t('chat.picker.voiceUploadStopped'), error: false });
      else setNote({ text: errorText(problem, t('chat.picker.voiceSendFailed')), error: true });
      throw problem;
    }
    setSending(false);
    if (mounted.current) onCancel();
  };

  let body: JSX.Element;
  let status = '';
  if (phase === 'failed') {
    body = (
      <div class="chat-voice chat-voice-failed">
        <Icon name="circle-alert" size={18} class="text-fg-error" />
        <p role="alert" class="min-w-0 flex-1 text-sm">
          {error}
        </p>
        <Button ref={retryButton} size="sm" variant="soft" icon="refresh" onClick={() => setAttempt((n) => n + 1)}>
          {t('core.action.retry')}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('core.action.close')}
        </Button>
      </div>
    );
  } else if (phase === 'preview' && clip) {
    status = t('chat.picker.voiceReady', { time: formatVoiceClock(clip.seconds) });
    body = (
      <Preview
        clip={clip}
        sending={sending}
        note={note}
        onNote={setNote}
        onDiscard={onCancel}
        onSend={send}
        sendRef={sendButton}
      />
    );
  } else {
    const recording = phase === 'recording';
    const waiting = phase === 'starting' ? t('chat.picker.voiceStarting') : t('chat.picker.voiceFinishing');
    if (recording) status = t('chat.picker.voiceRecordingStarted');
    body = (
      <div class="chat-voice chat-voice-recording" data-phase={phase}>
        <IconButton icon="x" label={t('chat.picker.voiceCancel')} onClick={cancel} />
        {recording ? <span class="chat-voice-dot" aria-hidden="true" /> : <Spinner size="sm" label={waiting} />}
        <span class="chat-voice-clock" role="timer">
          <span class="sr-only">{t('chat.picker.voiceRecording')} </span>
          {formatVoiceClock(elapsed)}
        </span>
        <span ref={meter.bars} class="chat-voice-meter" aria-hidden="true">
          {BAR_IDS.map((id) => (
            <i key={id} />
          ))}
        </span>
        <Button ref={stopButton} variant="primary" size="sm" icon="square" disabled={!recording} onClick={stop}>
          {t('chat.picker.voiceStop')}
        </Button>
      </div>
    );
  }

  return (
    <div class="chat-picker chat-voice-recorder">
      {body}
      <p class="sr-only" aria-live="polite">
        {status}
      </p>
    </div>
  );
}
