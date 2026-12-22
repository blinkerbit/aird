// The blink viewer: full screen, one person's blinks after another. Progress
// segments at the top; tap the right side (or →) for the next blink, the left
// (or ←) for the one before; hold, Space or the pause button to pause; swipe
// down or Escape to close. Photos and text stay 5 s, a video its length; a
// slider under the picture jumps anywhere in it. Sound stays the way you left
// it (off the first time). Someone else's blink has a
// reply box and quick reactions that go to your direct chat with them; your
// own shows who saw it, and Delete.
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { actionContext, ensureAction, runAction } from '@actions';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog, openDialog } from '@kit/dialog';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { Spinner } from '@kit/states';
import { readStored, writeStored } from '@lib/storage';
import { toast } from '@kit/toast';
import { currentLanguage, t } from '@shell';
import { blinksApi } from '../data/api';
import { startIndex } from '../data/rings';
import type { Blink, BlinkList, ViewersReply } from '../source/wire';
import { registerBlinkIcons } from './icons';
import { E2EEMark, useOpened } from './opened';

/** How long a photo or a text blink stays. */
export const STILL_MS = 5000;
const TICK_MS = 50;
/** A press held this long pauses instead of moving on. */
const HOLD_MS = 220;
/** A drag down this far closes the viewer. */
const SWIPE_CLOSE_PX = 90;
/** Remembered across blinks, people and visits: whether videos play with sound. */
const SOUND_KEY = 'blinks.sound';
/** How loud videos play when sound is on (0.05 to 1); also kept across visits. */
const VOLUME_KEY = 'blinks.volume';
const clampVolume = (value: unknown): number => (typeof value === 'number' && value >= 0.05 && value <= 1 ? value : 1);
export const QUICK_REACTIONS = ['❤️', '😂', '😮', '😢', '👏'] as const;

export interface ViewerOptions {
  /** People whose blinks play, one after another (usernames). */
  readonly people: readonly string[];
  /** Start at this blink of the first person (else their first unseen). */
  readonly startId?: string;
  /** Something changed (seen, deleted, muted): refresh what shows rings. */
  readonly onChange?: () => void;
}

export function ago(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return t('blinks.ago.now');
  if (minutes < 60) return t('blinks.ago.minutes', { count: minutes });
  return t('blinks.ago.hours', { count: Math.floor(minutes / 60) });
}

function timeOf(at: number): string {
  return new Intl.DateTimeFormat(currentLanguage(), {
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** Presses on controls are theirs, not the stage's. */
const onControl = (target: EventTarget | null) => target instanceof Element && target.closest('input, textarea, button, select, a, [contenteditable="true"]') !== null;

/** Open the viewer over the page. Settles when it closes. */
export async function openViewer(options: ViewerOptions): Promise<void> {
  registerBlinkIcons();
  if (!options.people.length) return;
  await openDialog<true>((slot) => (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('blinks.viewer.title')}
      hideTitle
      size="full"
      class="blinks-viewer-dialog"
      initialFocus=".blinks-stage"
    >
      <Viewer {...options} onClose={() => slot.done(null)} />
    </Dialog>
  ));
}

// ── The playlist: people, their blinks, where we are ─────────────────────

interface Playlist {
  readonly username: string;
  readonly list: BlinkList | null;
  readonly failed: boolean;
  readonly index: number;
  readonly current: Blink | undefined;
  readonly next: () => void;
  readonly prev: () => void;
  /** Change the loaded list (seen, muted, deleted). */
  readonly update: (change: (list: BlinkList) => BlinkList) => void;
  /** Your own blink was deleted: show the next one, or move on. */
  readonly dropCurrent: () => void;
}

function usePlaylist(people: readonly string[], startId: string | undefined, onClose: () => void): Playlist {
  const [personAt, setPersonAt] = useState(0);
  const [list, setList] = useState<BlinkList | null>(null);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);
  const fromEnd = useRef(false);
  const step = useRef(1);
  const wanted = useRef(startId);
  const username = people[personAt] ?? '';

  const move = (by: number) => {
    const to = personAt + by;
    if (to < 0 || to >= people.length) {
      onClose();
      return;
    }
    step.current = by;
    fromEnd.current = by < 0;
    setPersonAt(to);
  };
  const latestMove = useRef(move);
  latestMove.current = move;

  useEffect(() => {
    let cancelled = false;
    setList(null);
    setFailed(false);
    blinksApi.listOf(username).then(
      (reply) => {
        if (cancelled) return;
        const target = wanted.current;
        wanted.current = undefined;
        // Gone meanwhile (expired, deleted): on to the next person.
        if (!reply.blinks.length) {
          latestMove.current(step.current);
          return;
        }
        const asked = target ? reply.blinks.findIndex((blink) => blink.id === target) : -1;
        let at = fromEnd.current ? reply.blinks.length - 1 : startIndex(reply.blinks);
        if (asked >= 0) at = asked;
        fromEnd.current = false;
        setList(reply);
        setIndex(at);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [username]);

  const count = list?.blinks.length ?? 0;
  return {
    username,
    list,
    failed,
    index,
    current: list?.blinks[index],
    next: () => (index < count - 1 ? setIndex(index + 1) : move(1)),
    prev: () => {
      if (index > 0) setIndex(index - 1);
      else if (personAt > 0) move(-1);
    },
    update: (change) => setList((before) => (before ? change(before) : before)),
    dropCurrent: () => {
      if (!list) return;
      const left = list.blinks.filter((_, at) => at !== index);
      if (!left.length) {
        move(1);
        return;
      }
      setList({ ...list, blinks: left });
      setIndex(Math.min(index, left.length - 1));
    },
  };
}

/** Milliseconds shown of the current photo or text; calls onDone at STILL_MS. Videos keep their own time. */
function useStillTimer(running: boolean, key: string | undefined, onDone: () => void): [number, (value: number) => void] {
  const [elapsed, setElapsed] = useState(0);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => setElapsed(0), [key]);
  useEffect(() => {
    if (!running) return;
    const started = Date.now() - elapsed;
    const timer = setInterval(() => {
      const value = Date.now() - started;
      if (value >= STILL_MS) {
        clearInterval(timer);
        done.current();
      } else setElapsed(value);
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [running, key]);
  return [elapsed, setElapsed];
}

function useHidden(): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const onVisibility = () => setHidden(document.visibilityState === 'hidden');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);
  return hidden;
}

/** Seen: told to the server once per blink (never for your own). */
function useMarkSeen(current: Blink | undefined, mine: boolean, update: Playlist['update'], onChange: (() => void) | undefined): void {
  const viewed = useRef(new Set<string>());
  useEffect(() => {
    if (!current || mine || current.seen || viewed.current.has(current.id)) return;
    const id = current.id;
    viewed.current.add(id);
    update((before) => ({
      ...before,
      blinks: before.blinks.map((blink) => (blink.id === id ? { ...blink, seen: true } : blink)),
    }));
    blinksApi.view(id).then(
      () => onChange?.(),
      () => undefined,
    );
  }, [current?.id]);
}

/** A video plays while nothing holds it, and pauses when something does. */
function useVideoPlayback(video: RefObject<HTMLVideoElement | null>, current: Blink | undefined, stopped: boolean, ready: boolean, onBlocked: () => void): void {
  useEffect(() => {
    const el = video.current;
    if (!el || current?.kind !== 'video') return;
    if (stopped) {
      if (ready) el.pause();
      return;
    }
    // A browser may refuse sound before anything was pressed: play on, silent, and show the button off.
    void el.play()?.catch(() => {
      if (el.muted) return;
      el.muted = true;
      onBlocked();
      void el.play()?.catch(() => undefined);
    });
  }, [stopped, ready, current?.id]);
}

interface Gestures {
  readonly onPointerDown: (event: PointerEvent) => void;
  readonly onPointerUp: (event: PointerEvent) => void;
  readonly onPointerCancel: () => void;
}

/** Tap left third: back; elsewhere: on. Hold: pause while held. Drag down: close. */
function useStageGestures(moves: RefObject<{ next: () => void; prev: () => void }>, onClose: () => void, setHeld: (held: boolean) => void): Gestures {
  const press = useRef<{
    x: number;
    y: number;
    held: boolean;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  return {
    onPointerDown: (event) => {
      if (onControl(event.target) || event.button > 0) return;
      const start = {
        x: event.clientX,
        y: event.clientY,
        held: false,
        timer: setTimeout(() => undefined, 0),
      };
      start.timer = setTimeout(() => {
        start.held = true;
        setHeld(true);
      }, HOLD_MS);
      press.current = start;
    },
    onPointerUp: (event) => {
      const start = press.current;
      press.current = null;
      if (!start) return;
      clearTimeout(start.timer);
      setHeld(false);
      const dy = event.clientY - start.y;
      if (dy > SWIPE_CLOSE_PX && Math.abs(event.clientX - start.x) < dy) onClose();
      else if (!start.held) {
        const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
        if (event.clientX - box.left < box.width / 3) moves.current?.prev();
        else moves.current?.next();
      }
    },
    onPointerCancel: () => {
      if (press.current) clearTimeout(press.current.timer);
      press.current = null;
      setHeld(false);
    },
  };
}

// ── Parts ────────────────────────────────────────────────────────────────

function Segments({ blinks, index, fraction }: Readonly<{ blinks: readonly Blink[]; index: number; fraction: number }>) {
  return (
    <div class="blinks-segments" aria-hidden="true">
      {blinks.map((blink, at) => {
        let width = 0;
        if (at < index) width = 100;
        else if (at === index) width = fraction * 100;
        return (
          <span key={blink.id} class="blinks-segment">
            <span class="blinks-segment-fill" style={{ width: `${width}%` }} />
          </span>
        );
      })}
    </div>
  );
}

interface FaceProps {
  readonly blink: Blink;
  readonly name: string;
  readonly soundOn: boolean;
  readonly video: RefObject<HTMLVideoElement | null>;
  readonly onReady: () => void;
  readonly onTime: (ms: number) => void;
  readonly onEnded: () => void;
}

function Face({ blink: given, name, soundOn, video, onReady, onTime, onEnded }: Readonly<FaceProps>) {
  const blink = useOpened(given, onReady);
  if (blink.kind === 'text') {
    return (
      <div class={`blinks-card blinks-bg-${blink.bg ?? 0} blinks-font-${blink.font ?? 0}`}>
        <p>{blink.text}</p>
        <E2EEMark state={blink.opened} />
      </div>
    );
  }
  const caption = blink.caption ? <figcaption class="blinks-caption">{blink.caption}</figcaption> : null;
  if (blink.kind === 'photo') {
    return (
      <figure class="blinks-media">
        {blink.mediaUrl ? (
          <img key={blink.id} src={blink.mediaUrl} alt={blink.caption || t('blinks.viewer.photoBy', { name })} draggable={false} onLoad={onReady} onError={onReady} />
        ) : null}
        {caption}
        <E2EEMark state={blink.opened} />
      </figure>
    );
  }
  return (
    <figure class="blinks-media">
      <E2EEMark state={blink.opened} />
      <video
        key={blink.id}
        ref={video}
        src={blink.mediaUrl}
        poster={blink.thumbUrl}
        playsInline
        autoPlay
        muted={!soundOn}
        preload="auto"
        aria-label={blink.caption || t('blinks.viewer.videoBy', { name })}
        onLoadedData={onReady}
        onCanPlay={onReady}
        onError={onReady}
        onTimeUpdate={(event) => onTime(event.currentTarget.currentTime * 1000)}
        onEnded={onEnded}
      />
      {caption}
    </figure>
  );
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

interface ScrubProps {
  readonly elapsed: number;
  readonly duration: number;
  readonly onSeek: (ms: number) => void;
  readonly onScrub: (scrubbing: boolean) => void;
}

/** The slider under the picture: drag (or arrow keys) to any moment; playing holds still while you drag. */
function Scrubber({ elapsed, duration, onSeek, onScrub }: Readonly<ScrubProps>) {
  const value = Math.min(Math.max(0, elapsed), duration);
  const done = () => onScrub(false);
  return (
    <div class="blinks-scrub">
      <span class="blinks-scrub-time">{clock(value)}</span>
      <input
        class="blinks-scrub-range"
        type="range"
        min={0}
        max={duration}
        step={50}
        value={value}
        style={{
          '--blinks-fill': `${duration ? (value / duration) * 100 : 0}%`,
        }}
        aria-label={t('blinks.viewer.seek')}
        aria-valuetext={t('blinks.viewer.seekValue', {
          at: clock(value),
          total: clock(duration),
        })}
        onPointerDown={() => onScrub(true)}
        onPointerUp={done}
        onPointerCancel={done}
        onChange={done}
        onBlur={done}
        onInput={(event) => onSeek(Number(event.currentTarget.value))}
      />
      <span class="blinks-scrub-time">{clock(duration)}</span>
    </div>
  );
}

function ViewersPanel({
  viewers,
  onBack,
}: Readonly<{
  viewers: ViewersReply | 'loading' | 'failed';
  onBack: () => void;
}>) {
  let body: ComponentChildren;
  if (viewers === 'loading') body = <Spinner />;
  else if (viewers === 'failed') body = <p class="blinks-muted">{t('blinks.viewer.viewersFailed')}</p>;
  else if (!viewers.viewers.length) body = <p class="blinks-muted">{t('blinks.viewer.noViewers')}</p>;
  else {
    body = (
      <ul class="blinks-viewers-list">
        {viewers.viewers.map((person) => (
          <li key={person.username}>
            <Avatar
              person={{
                username: person.username,
                name: person.name,
                avatarUrl: person.avatarUrl,
              }}
              size={32}
              label=""
            />
            <span class="blinks-viewers-name">{person.name || person.username}</span>
            <time dateTime={new Date(person.at).toISOString()}>{timeOf(person.at)}</time>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section class="blinks-viewers" aria-label={t('blinks.viewer.viewers')}>
      <header class="blinks-viewers-head">
        <IconButton icon="arrow-left" label={t('blinks.viewer.back')} variant="ghost" size="sm" onClick={onBack} />
        <h3>{t('blinks.viewer.viewers')}</h3>
      </header>
      {body}
    </section>
  );
}

function ReplyBox({
  name,
  onSend,
  onTyping,
}: Readonly<{
  name: string;
  onSend: (text: string) => Promise<boolean>;
  onTyping: (typing: boolean) => void;
}>) {
  const [reply, setReply] = useState('');
  const send = async (text: string) => {
    if (await onSend(text)) setReply('');
  };
  return (
    <div class="blinks-viewer-foot">
      <form
        class="blinks-reply"
        onSubmit={(event) => {
          event.preventDefault();
          void send(reply);
        }}
      >
        <input
          class="input input-sm blinks-reply-input"
          type="text"
          value={reply}
          maxLength={1000}
          placeholder={t('blinks.reply.placeholder', { name })}
          aria-label={t('blinks.reply.placeholder', { name })}
          onInput={(event) => setReply(event.currentTarget.value)}
          onFocus={() => onTyping(true)}
          onBlur={() => onTyping(false)}
        />
        <IconButton icon="send" label={t('blinks.reply.send')} variant="primary" size="sm" disabled={!reply.trim()} onClick={() => send(reply)} />
      </form>
      <div class="blinks-reactions" role="group" aria-label={t('blinks.reply.reactions')}>
        {QUICK_REACTIONS.map((emoji) => (
          <button key={emoji} type="button" class="blinks-reaction" aria-label={t('blinks.reply.react', { emoji })} onClick={() => void onSend(emoji)}>
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Send `text` to the poster's direct chat (Chat's chat.blink-reply). True once sent. */
async function sendReply(username: string, name: string, blinkId: string, text: string): Promise<boolean> {
  const wanted = text.trim();
  if (!wanted) return false;
  const action = await ensureAction('chat.blink-reply');
  if (!action) {
    toast({ message: t('blinks.reply.failed'), tone: 'error' });
    return false;
  }
  const sent = await runAction(action, {
    ...actionContext.value,
    selection: [
      {
        kind: 'person',
        id: username,
        title: t('blinks.reply.message', { text: wanted }),
        url: `/blinks?reply=${encodeURIComponent(blinkId)}`,
      },
    ],
  });
  if (sent) toast({ message: t('blinks.reply.sent', { name }), tone: 'success' });
  return sent;
}

function OwnFoot({
  blink,
  onViewers,
  onDelete,
}: Readonly<{
  blink: Blink;
  onViewers: () => void;
  onDelete: () => Promise<void>;
}>) {
  return (
    <div class="blinks-viewer-foot">
      <button type="button" class="blinks-seen" onClick={onViewers}>
        <Icon name="eye" size={16} />
        <span>{t('blinks.seenBy', { count: blink.views ?? 0 })}</span>
      </button>
      <Button variant="ghost" size="sm" icon="trash" onClick={onDelete}>
        {t('blinks.viewer.delete')}
      </Button>
    </div>
  );
}

interface FootProps {
  readonly blink: Blink;
  readonly mine: boolean;
  readonly name: string;
  readonly onViewers: () => void;
  readonly onDelete: () => Promise<void>;
  readonly onTyping: (typing: boolean) => void;
  readonly onSend: (text: string) => Promise<boolean>;
}

/** Your own blink: who saw it, Delete. Someone else's: reply and reactions. */
function Foot({ blink, mine, name, onViewers, onDelete, onTyping, onSend }: Readonly<FootProps>) {
  return mine ? <OwnFoot blink={blink} onViewers={onViewers} onDelete={onDelete} /> : <ReplyBox name={name} onTyping={onTyping} onSend={onSend} />;
}

interface SoundProps {
  readonly soundOn: boolean;
  readonly volume: number;
  readonly onSound: () => void;
  readonly onVolume: (value: number) => void;
}

/** A video's speaker button and volume slider (the slider reads 0 while sound is off). */
function SoundControls({ soundOn, volume, onSound, onVolume }: Readonly<SoundProps>) {
  const level = soundOn ? volume : 0;
  return (
    <>
      <input
        class="blinks-volume"
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={level}
        style={{ '--blinks-fill': `${level * 100}%` }}
        aria-label={t('blinks.viewer.volume')}
        aria-valuetext={`${Math.round(level * 100)}%`}
        onInput={(event) => onVolume(Number(event.currentTarget.value))}
      />
      <IconButton icon={soundOn ? 'volume-2' : 'volume-x'} label={t(soundOn ? 'blinks.viewer.soundOff' : 'blinks.viewer.soundOn')} variant="ghost" size="sm" onClick={onSound} />
    </>
  );
}

interface TopBarProps {
  readonly list: BlinkList | null;
  readonly current: Blink | undefined;
  readonly name: string;
  readonly mine: boolean;
  readonly paused: boolean;
  readonly soundOn: boolean;
  readonly volume: number;
  readonly menu: readonly MenuEntry[];
  readonly onPause: () => void;
  readonly onSound: () => void;
  readonly onVolume: (value: number) => void;
  readonly onClose: () => void;
}

function TopBar({ list, current, name, mine, paused, soundOn, volume, menu, onPause, onSound, onVolume, onClose }: Readonly<TopBarProps>) {
  return (
    <div class="blinks-viewer-bar">
      {list ? (
        <Avatar
          person={{
            username: list.person.username,
            name,
            avatarUrl: list.person.avatarUrl,
          }}
          size={32}
          label=""
        />
      ) : null}
      <span class="blinks-viewer-who">
        <span class="blinks-viewer-name">{mine ? t('blinks.ring.yours') : name}</span>
        {current ? <span class="blinks-viewer-ago">{ago(current.createdAt)}</span> : null}
      </span>
      <span class="blinks-viewer-tools">
        {current?.kind === 'video' ? <SoundControls soundOn={soundOn} volume={volume} onSound={onSound} onVolume={onVolume} /> : null}
        <IconButton icon={paused ? 'play' : 'pause'} label={t(paused ? 'blinks.viewer.play' : 'blinks.viewer.pause')} variant="ghost" size="sm" onClick={onPause} />
        {menu.length ? <MenuButton entries={menu} label={t('blinks.viewer.more')} icon="more-vertical" variant="ghost" size="sm" /> : null}
        <IconButton icon="x" label={t('blinks.viewer.close')} variant="ghost" size="sm" onClick={onClose} />
      </span>
    </div>
  );
}

function StageNote({ failed, onClose }: Readonly<{ failed: boolean; onClose: () => void }>) {
  if (!failed) {
    return (
      <div class="blinks-stage-note" role="status">
        <Spinner />
        <span class="sr-only">{t('blinks.viewer.loading')}</span>
      </div>
    );
  }
  return (
    <div class="blinks-stage-note">
      <p>{t('blinks.viewer.loadFailed')}</p>
      <Button variant="secondary" size="sm" onClick={onClose}>
        {t('blinks.viewer.close')}
      </Button>
    </div>
  );
}

function viewerMenu(list: BlinkList | null, mine: boolean, remove: () => Promise<void>, toggleMute: () => Promise<void>): MenuEntry[] {
  if (!list) return [];
  if (mine)
    return [
      {
        id: 'delete',
        label: t('blinks.viewer.delete'),
        icon: 'trash',
        danger: true,
        run: remove,
      },
    ];
  const muted = list.person.muted;
  return [
    {
      id: 'mute',
      label: t(muted ? 'blinks.action.unmute' : 'blinks.action.mute'),
      icon: muted ? 'bell' : 'bell-off',
      run: toggleMute,
    },
  ];
}

/** Arrows move, Space pauses; not while typing a reply or in a menu, and Space on a button presses it. */
function viewerKeys(moves: { readonly current: { next: () => void; prev: () => void } }, togglePause: () => void) {
  return (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"]')) return;
    if (event.key === 'ArrowRight') moves.current.next();
    else if (event.key === 'ArrowLeft') moves.current.prev();
    else if (event.key !== ' ' || target?.closest('button, a')) return;
    else togglePause();
    event.preventDefault();
  };
}

// ── The viewer ───────────────────────────────────────────────────────────

export interface ViewerProps extends ViewerOptions {
  readonly onClose: () => void;
}

export function Viewer({ people, startId, onChange, onClose }: Readonly<ViewerProps>) {
  const play = usePlaylist(people, startId, onClose);
  const { list, current } = play;
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [typing, setTyping] = useState(false);
  const [viewers, setViewers] = useState<ViewersReply | 'loading' | 'failed' | null>(null);
  const [soundOn, setSoundOn] = useState(() => readStored<boolean>(SOUND_KEY) === true);
  const [volume, setVolume] = useState(() => clampVolume(readStored<number>(VOLUME_KEY)));
  const [scrubbing, setScrubbing] = useState(false);
  const [ready, setReady] = useState(false);
  const hidden = useHidden();
  const video = useRef<HTMLVideoElement>(null);
  const moves = useRef({ next: play.next, prev: play.prev });
  moves.current = { next: play.next, prev: play.prev };
  const mine = current?.views !== undefined;
  const name = list?.person.name || play.username;
  const stopped = paused || held || typing || scrubbing || hidden || viewers !== null || !ready || !current;
  const [elapsed, setElapsed] = useStillTimer(!stopped && current?.kind !== 'video', current?.id, () => moves.current.next());
  const gestures = useStageGestures(moves, onClose, setHeld);

  // Each blink: a text is ready at once, a photo or video once loaded.
  useEffect(() => {
    setReady(current?.kind === 'text');
    setViewers(null);
  }, [current?.id]);

  useMarkSeen(current, mine, play.update, onChange);
  useVideoPlayback(video, current, stopped, ready, () => setSoundOn(false));
  useEffect(() => {
    if (video.current) video.current.volume = volume;
  }, [volume, current?.id, ready]);

  const onKeyDown = viewerKeys(moves, () => setPaused((value) => !value));

  const toggleMute = async (): Promise<void> => {
    if (!list) return;
    const muted = !list.person.muted;
    await blinksApi.mute(list.person.username, muted);
    play.update((before) => ({
      ...before,
      person: { ...before.person, muted },
    }));
    toast({
      message: t(muted ? 'blinks.muted.on' : 'blinks.muted.off', { name }),
      tone: 'success',
    });
    onChange?.();
  };

  const remove = async (): Promise<void> => {
    if (!current) return;
    setPaused(true);
    const ok = await confirmDialog({
      title: t('blinks.viewer.delete'),
      body: t('blinks.viewer.deleteConfirm'),
      confirmLabel: t('blinks.viewer.delete'),
      danger: true,
    });
    setPaused(false);
    if (!ok) return;
    await blinksApi.remove(current.id);
    toast({ message: t('blinks.viewer.deleted'), tone: 'success' });
    onChange?.();
    play.dropCurrent();
  };

  const showViewers = async (): Promise<void> => {
    if (!current) return;
    setViewers('loading');
    setViewers(await blinksApi.viewers(current.id).catch(() => 'failed' as const));
  };

  const menu = viewerMenu(list, mine, remove, toggleMute);

  const duration = current?.kind === 'video' ? current.durationMs || 1 : STILL_MS;

  const seek = (ms: number) => {
    setElapsed(ms);
    const el = video.current;
    if (el && current?.kind === 'video') el.currentTime = ms / 1000;
  };
  const setSound = (next: boolean) => {
    setSoundOn(next);
    writeStored(SOUND_KEY, next);
  };
  const toggleSound = () => setSound(!soundOn);
  // The slider: all the way down is "sound off"; anything above turns sound on at that level.
  const changeVolume = (value: number) => {
    if (value <= 0) {
      setSound(false);
      return;
    }
    const level = clampVolume(value);
    setVolume(level);
    writeStored(VOLUME_KEY, level);
    if (!soundOn) setSound(true);
  };
  return (
    <div class="blinks-viewer" onKeyDown={onKeyDown}>
      <div class="blinks-viewer-top">
        <Segments blinks={list?.blinks ?? []} index={play.index} fraction={Math.min(1, elapsed / duration)} />
        <TopBar
          list={list}
          current={current}
          name={name}
          mine={mine}
          paused={paused}
          soundOn={soundOn}
          volume={volume}
          menu={menu}
          onPause={() => setPaused(!paused)}
          onSound={toggleSound}
          onVolume={changeVolume}
          onClose={onClose}
        />
      </div>
      <div
        class="blinks-stage"
        tabIndex={0}
        role="group"
        aria-roledescription={t('blinks.viewer.role')}
        aria-label={
          current
            ? t('blinks.viewer.position', {
                name,
                n: play.index + 1,
                count: list?.blinks.length ?? 0,
              })
            : t('blinks.viewer.loading')
        }
        {...gestures}
        onContextMenu={(event) => event.preventDefault()}
      >
        {current ? (
          <Face blink={current} name={name} soundOn={soundOn} video={video} onReady={() => setReady(true)} onTime={setElapsed} onEnded={() => moves.current.next()} />
        ) : (
          <StageNote failed={play.failed} onClose={onClose} />
        )}
        <button type="button" class="blinks-nav blinks-nav-prev" aria-label={t('blinks.viewer.prev')} onClick={() => moves.current.prev()}>
          <Icon name="chevron-left" size={22} />
        </button>
        <button type="button" class="blinks-nav blinks-nav-next" aria-label={t('blinks.viewer.next')} onClick={() => moves.current.next()}>
          <Icon name="chevron-right" size={22} />
        </button>
        {paused || held ? (
          <span class="blinks-paused" aria-live="polite">
            {t('blinks.viewer.paused')}
          </span>
        ) : null}
      </div>
      {current ? <Scrubber elapsed={elapsed} duration={duration} onSeek={seek} onScrub={setScrubbing} /> : null}
      {current ? (
        <Foot
          blink={current}
          mine={mine}
          name={name}
          onViewers={() => void showViewers()}
          onDelete={remove}
          onTyping={setTyping}
          onSend={(text) => sendReply(play.username, name, current.id, text)}
        />
      ) : null}
      {viewers === null ? null : <ViewersPanel viewers={viewers} onBack={() => setViewers(null)} />}
    </div>
  );
}
