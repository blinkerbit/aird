// New blink: a text card (colour and font), a photo, or a video (picked, or
// recorded here with the camera), who can see it, and the note that blinks
// last 24 hours. Everything the server would refuse is checked here first:
// lengths, sizes, types, a video's length; a video's poster frame is made
// in the browser.
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { toast } from '@kit/toast';
import { t, useMe } from '@shell';
import { blinksApi } from '../data/api';
import { BG_COUNT, CAPTION_MAX, checkCaption, checkPhoto, checkText, checkVideo, clock, FONT_COUNT, length, probeVideo, TEXT_MAX, VIDEO_MAX_SECONDS, type Problem, type VideoFacts } from '../data/media';
import type { AudienceInfo, Blink, BlinkKind } from '../source/wire';
import { audienceOf, AudienceFields, audienceProblem, draftOf, NO_AUDIENCE, type AudienceDraft } from './audience';
import { registerBlinkIcons } from './icons';
import { E2EENote, useReadiness } from './opened';
import { useRecorder, type Recorder } from './recorder';

/** What a refusal from the server means, in words. */
export function errorText(error: unknown): string {
  if (!isEngineError(error)) return t('blinks.error.generic');
  const said = error.message;
  if (said === 'quota_exceeded') return t('blinks.error.quota');
  if (error.code === 'offline' || error.code === 'timeout') return t('blinks.error.offline');
  if (error.status === 429) return t('blinks.error.tooMany');
  if (error.status === 413) return t('blinks.problem.too_large');
  if (said === 'duration') return t('blinks.problem.too_long_video');
  if (said === 'file' || said === 'poster') return t('blinks.problem.bad_type');
  if (['people', 'tag', 'mode', 'audience'].includes(said)) return t('blinks.problem.audience');
  return t('blinks.error.generic');
}

export function problemText(problem: Problem | 'unreadable' | 'camera'): string {
  if (problem === 'too_long') return t('blinks.problem.too_long', { max: TEXT_MAX });
  return t(`blinks.problem.${problem}`);
}

/** Open the composer; resolves the posted blink, or null. */
export function openComposer(): Promise<Blink | null> {
  registerBlinkIcons();
  return openDialog<Blink>((slot) => (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('blinks.composer.title')} size="md" variant="sheet" dismissable={false} class="blinks-composer-dialog">
      <Composer onDone={slot.done} />
    </Dialog>
  ));
}

// ── Text ─────────────────────────────────────────────────────────────────

interface TextDraft {
  readonly text: string;
  readonly bg: number;
  readonly font: number;
}

function TextFields({ draft, onChange }: Readonly<{ draft: TextDraft; onChange: (draft: TextDraft) => void }>) {
  const count = length(draft.text);
  return (
    <div class="blinks-compose-text">
      <div class={`blinks-card blinks-card-edit blinks-bg-${draft.bg} blinks-font-${draft.font}`}>
        <textarea
          class="blinks-card-input"
          value={draft.text}
          rows={4}
          aria-label={t('blinks.composer.textLabel')}
          placeholder={t('blinks.composer.textPlaceholder')}
          onInput={(event) => onChange({ ...draft, text: event.currentTarget.value })}
        />
      </div>
      <p class={`blinks-count ${count > TEXT_MAX ? 'blinks-count-over' : ''}`} aria-live="polite">
        {t('blinks.composer.count', { count, max: TEXT_MAX })}
      </p>
      <div class="blinks-swatches" role="radiogroup" aria-label={t('blinks.composer.colour')}>
        {Array.from({ length: BG_COUNT }, (_, at) => (
          <button
            key={at}
            type="button"
            role="radio"
            aria-checked={draft.bg === at}
            aria-label={t('blinks.composer.colourN', { n: at + 1 })}
            class={`blinks-swatch blinks-bg-${at}`}
            onClick={() => onChange({ ...draft, bg: at })}
          />
        ))}
      </div>
      <div class="blinks-fonts" role="radiogroup" aria-label={t('blinks.composer.font')}>
        {Array.from({ length: FONT_COUNT }, (_, at) => (
          <button key={at} type="button" role="radio" aria-checked={draft.font === at} class={`blinks-font-choice blinks-font-${at}`} onClick={() => onChange({ ...draft, font: at })}>
            {t(`blinks.font.${at}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

// ── Photo and video ──────────────────────────────────────────────────────

interface MediaDraft {
  readonly file: Blob | null;
  readonly facts: VideoFacts | null;
  readonly caption: string;
}

function LiveCamera({ stream, elapsed }: Readonly<{ stream: MediaStream; elapsed: number }>) {
  const live = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (live.current) live.current.srcObject = stream;
  }, [stream]);
  return (
    <div class="blinks-compose-preview">
      <video ref={live} autoPlay muted playsInline aria-label={t('blinks.composer.camera')} />
      <span class="blinks-rec" aria-live="polite">
        <span class="blinks-rec-dot" aria-hidden="true" />
        {t('blinks.composer.recording', { time: clock(elapsed), max: clock(VIDEO_MAX_SECONDS) })}
      </span>
    </div>
  );
}

function Preview({ kind, draft, checking }: Readonly<{ kind: BlinkKind; draft: MediaDraft; checking: boolean }>) {
  const url = useMemo(() => (draft.file ? URL.createObjectURL(draft.file) : null), [draft.file]);
  useEffect(() => () => (url ? URL.revokeObjectURL(url) : undefined), [url]);
  if (checking) {
    return (
      <div class="blinks-compose-preview blinks-compose-empty" role="status">
        <Spinner />
        <span>{t('blinks.composer.checking')}</span>
      </div>
    );
  }
  if (!url) return null;
  if (kind === 'photo') {
    return (
      <div class="blinks-compose-preview">
        <img src={url} alt={t('blinks.composer.photoPreview')} />
      </div>
    );
  }
  return (
    <div class="blinks-compose-preview">
      <video src={url} controls muted playsInline aria-label={t('blinks.composer.videoPreview')} />
      {draft.facts ? <span class="blinks-compose-length">{clock(draft.facts.seconds)}</span> : null}
    </div>
  );
}

function FileInput({ accept, inputRef, onFile }: Readonly<{ accept: string; inputRef: { current: HTMLInputElement | null }; onFile: (file: File | undefined) => void }>) {
  return (
    <input
      ref={inputRef}
      type="file"
      accept={accept}
      class="hidden"
      tabIndex={-1}
      aria-hidden="true"
      onChange={(event) => {
        const input = event.currentTarget;
        onFile(input.files?.[0]);
        input.value = '';
      }}
    />
  );
}

interface MediaFieldsProps {
  readonly kind: BlinkKind;
  readonly draft: MediaDraft;
  readonly checking: boolean;
  readonly recorder: Recorder;
  readonly onPickPhoto: () => void;
  readonly onPickVideo: () => void;
  readonly onRecord: () => Promise<void>;
  readonly onCaption: (caption: string) => void;
  /** The hidden file inputs. */
  readonly children: ComponentChildren;
}

function MediaFields({ kind, draft, checking, recorder, onPickPhoto, onPickVideo, onRecord, onCaption, children }: Readonly<MediaFieldsProps>) {
  const recording = recorder.stream !== null;
  let buttons: ComponentChildren;
  if (kind === 'photo') {
    buttons = (
      <Button variant="secondary" icon="image" onClick={onPickPhoto}>
        {t(draft.file ? 'blinks.composer.another' : 'blinks.composer.pickPhoto')}
      </Button>
    );
  } else if (recording) {
    buttons = (
      <Button variant="danger" icon="square" onClick={recorder.stop}>
        {t('blinks.composer.stop')}
      </Button>
    );
  } else {
    buttons = (
      <>
        <Button variant="secondary" icon="video" onClick={onPickVideo} disabled={checking}>
          {t('blinks.composer.pickVideo')}
        </Button>
        <Button variant="secondary" icon="circle-dot" onClick={onRecord} disabled={checking}>
          {t('blinks.composer.record')}
        </Button>
      </>
    );
  }
  return (
    <div class="blinks-compose-media">
      {recorder.stream ? <LiveCamera stream={recorder.stream} elapsed={recorder.elapsed} /> : <Preview kind={kind} draft={draft} checking={checking} />}
      <div class="blinks-compose-pick">{buttons}</div>
      {children}
      <label class="blinks-field">
        <span>{t('blinks.composer.caption')}</span>
        <input
          class="input input-sm w-full"
          type="text"
          value={draft.caption}
          placeholder={t('blinks.composer.captionPlaceholder')}
          onInput={(event) => onCaption(event.currentTarget.value)}
        />
      </label>
    </div>
  );
}

// ── The composer ─────────────────────────────────────────────────────────

export interface ComposerProps {
  readonly onDone: (blink: Blink | null) => void;
  /** Tests: how videos are read (default: probeVideo). */
  readonly probe?: (file: Blob, knownSeconds?: number) => Promise<VideoFacts>;
}

const KINDS: readonly { id: BlinkKind; icon: string }[] = [
  { id: 'text', icon: 'type' },
  { id: 'photo', icon: 'camera' },
  { id: 'video', icon: 'video' },
];

export function Composer({ onDone, probe = probeVideo }: Readonly<ComposerProps>) {
  const [kind, setKind] = useState<BlinkKind>('text');
  const [text, setText] = useState<TextDraft>({ text: '', bg: 0, font: 0 });
  const [media, setMedia] = useState<MediaDraft>({ file: null, facts: null, caption: '' });
  const [checking, setChecking] = useState(false);
  const [info, setInfo] = useState<AudienceInfo | null>(null);
  const [audience, setAudience] = useState<AudienceDraft>(NO_AUDIENCE);
  const [problem, setProblem] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  // End to end (the e2ee flag): sealed on this device before it goes (data/e2ee.ts, loaded only then).
  const e2eeOn = useMe()?.flags['e2ee'] === true;
  // Said before posting: a blink to someone who hasn't turned encryption on goes readable.
  const chosenAudience = info && !audienceProblem(audience) ? audienceOf(audience) : null;
  const readiness = useReadiness(chosenAudience, e2eeOn);

  useEffect(() => {
    let cancelled = false;
    blinksApi.audience().then(
      (reply) => {
        if (cancelled) return;
        setInfo(reply);
        setAudience(draftOf(reply));
        if (reply.tags.some((tag) => tag.nameSpace)) {
          void import('../data/e2ee')
            .then((e2ee) => e2ee.openTagNames(reply))
            .then((opened) => {
              if (!cancelled) setInfo(opened);
            })
            .catch(() => undefined);
        }
      },
      () => {
        if (!cancelled) setInfo({ audience: { mode: 'chats', people: [], tag: null, hide: [] }, chats: [], tags: [] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const takeVideo = async (picked: Blob | undefined, knownSeconds?: number) => {
    if (!picked) return;
    setMedia((draft) => ({ ...draft, file: null, facts: null }));
    const early = checkVideo(picked, null);
    setProblem(early ? problemText(early) : null);
    if (early) return;
    setChecking(true);
    try {
      const facts = await probe(picked, knownSeconds);
      const wrong = checkVideo(picked, facts.seconds);
      if (wrong) setProblem(problemText(wrong));
      else setMedia((draft) => ({ ...draft, file: picked, facts }));
    } catch {
      setProblem(problemText('unreadable'));
    } finally {
      setChecking(false);
    }
  };
  const recorder = useRecorder((clip, seconds) => void takeVideo(clip, seconds));

  const takePhoto = (picked: File | undefined) => {
    if (!picked) return;
    const wrong = checkPhoto(picked);
    setProblem(wrong ? problemText(wrong) : null);
    setMedia((draft) => ({ ...draft, file: wrong ? null : picked, facts: null }));
  };

  const switchKind = (next: BlinkKind) => {
    recorder.cancel();
    setKind(next);
    setMedia((draft) => ({ ...draft, file: null, facts: null }));
    setProblem(null);
  };

  const record = async () => {
    setProblem(null);
    setMedia((draft) => ({ ...draft, file: null, facts: null }));
    if (!(await recorder.start())) setProblem(problemText('camera'));
  };

  /** The problem with what would be sent, or null when it can go. */
  const check = (): string | null => {
    if (kind === 'text') {
      const wrong = checkText(text.text);
      if (wrong) return problemText(wrong);
    } else if (!media.file) return t(kind === 'photo' ? 'blinks.problem.noPhoto' : 'blinks.problem.noVideo');
    else if (checkCaption(media.caption)) return t('blinks.problem.caption', { max: CAPTION_MAX });
    return audienceProblem(audience);
  };

  const send = async (): Promise<Blink> => {
    const chosen = audienceOf(audience);
    const e2ee = e2eeOn ? await import('../data/e2ee') : null;
    // null: this device has no keys; without a space: someone can't open it yet, so it goes plain.
    const sealer = e2ee ? await e2ee.sealerFor(chosen) : null;
    const id = sealer ? { id: sealer.prepared.id } : {};
    if (kind === 'text') {
      const body = e2ee && sealer ? await e2ee.sealText(sealer, text.text) : { text: text.text };
      return blinksApi.postText({ ...text, ...id, text: body.text, audience: chosen });
    }
    const { file, facts, caption } = media;
    setProgress(0);
    const onProgress = (sent: number, total: number) => setProgress(total ? Math.round((sent / total) * 100) : null);
    const input = {
      kind: kind === 'photo' ? ('photo' as const) : ('video' as const),
      file: file as Blob,
      ...(kind === 'video' && facts ? { poster: facts.poster, duration: facts.seconds, width: facts.width, height: facts.height } : {}),
      ...(caption.trim() ? { caption: caption.trim() } : {}),
    };
    if (e2ee && sealer?.space) return blinksApi.postForm(await e2ee.sealedMediaForm({ ...sealer, space: sealer.space }, input), onProgress);
    return blinksApi.postMedia(
      {
        ...input,
        ...id,
        ...(file instanceof File ? { fileName: file.name } : {}),
        audience: chosen,
      },
      onProgress,
    );
  };

  const post = async () => {
    const wrong = check();
    setProblem(wrong);
    // The button shows a cross; the reason is under it.
    if (wrong) throw new Error(wrong);
    try {
      const blink = await send();
      toast({ message: t('blinks.composer.posted'), tone: 'success' });
      onDone(blink);
    } catch (error) {
      setProgress(null);
      setProblem(errorText(error));
      throw error;
    }
  };

  const body =
    kind === 'text' ? (
      <TextFields draft={text} onChange={setText} />
    ) : (
      <MediaFields
        kind={kind}
        draft={media}
        checking={checking}
        recorder={recorder}
        onPickPhoto={() => photoInput.current?.click()}
        onPickVideo={() => videoInput.current?.click()}
        onRecord={record}
        onCaption={(caption) => setMedia((draft) => ({ ...draft, caption }))}
      >
        <FileInput accept="image/*" inputRef={photoInput} onFile={takePhoto} />
        <FileInput accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov" inputRef={videoInput} onFile={(picked) => void takeVideo(picked)} />
      </MediaFields>
    );

  return (
    <div class="blinks-composer">
      <div class="blinks-kinds" role="radiogroup" aria-label={t('blinks.composer.kind')}>
        {KINDS.map((item) => (
          <button key={item.id} type="button" role="radio" aria-checked={kind === item.id} class="blinks-kind" onClick={() => switchKind(item.id)}>
            <Icon name={item.icon} size={16} />
            <span>{t(`blinks.composer.${item.id}`)}</span>
          </button>
        ))}
      </div>
      {body}
      <AudienceFields info={info} draft={audience} onChange={setAudience} />
      <E2EENote readiness={readiness} />
      <p class="blinks-note">
        <Icon name="info" size={14} />
        <span>{t('blinks.composer.note')}</span>
      </p>
      {problem ? (
        <p class="blinks-problem" role="alert">
          {problem}
        </p>
      ) : null}
      <div class="blinks-composer-actions">
        <Button variant="ghost" onClick={() => onDone(null)}>
          {t('blinks.composer.cancel')}
        </Button>
        <Button variant="primary" icon="send" onClick={post} disabled={checking || !!recorder.stream}>
          {progress === null ? t('blinks.composer.post') : t('blinks.composer.posting', { percent: progress })}
        </Button>
      </div>
    </div>
  );
}
