// Secure Chat as signals for the UI. The engine (chat-secret.js) keeps every
// decision; this module loads it, mirrors its read model and turns its
// failures into toasts instead of alert().
import { batch, signal } from '@preact/signals';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import {
  hasSecureRooms,
  loadSecure,
  onSecure,
  secureEngine,
  secureSnapshot,
  setSecureFailHandler,
  type SecureEvent,
  type SecureRoom,
} from '@lib/legacy/chat/secret';

export const secureRooms = signal<readonly SecureRoom[]>([]);
export const secureViewing = signal<string | null>(null);
/** The engine's status line for the room on screen ('' when nothing to say). */
export const secureStatus = signal('');
/** Who is typing in the viewed room, until when. */
export const secureTyping = signal<{ readonly roomId: string; readonly from: string; readonly until: number } | null>(null);
/** The engine finished loading (or failed to): rooms below are the real list. */
export const secureReady = signal(false);
/** The engine loaded and works here. */
export const secureLoaded = signal(false);
/** The server has sent this tab every invite waiting for it (a link to one can open now). */
export const secureInvitesLoaded = signal(false);
/** Why each room this tab saw end has ended, for its page. */
export const secureEndedNotes = signal<ReadonlyMap<string, string>>(new Map());

const TYPING_MS = 1600;
/** How long a started Secure Chat waits for the server to name its room before it stops trying to open it. */
const OPEN_WAIT_MS = 20_000;
let booted: Promise<boolean> | null = null;
let queued = false;
/**
 * The room asked for with startSecure: the engine has a new room only once the
 * server answers the invite. It opens then, unless the person has gone to
 * another page meanwhile (the dock starts rooms from any page).
 */
let opening: { readonly peer: string; readonly until: number; readonly page: string } | null = null;

function currentPage(): string {
  return globalThis.location.pathname;
}

function waitingFor(peer: string): boolean {
  return opening?.peer === peer;
}

function openStarted(rooms: readonly SecureRoom[]): void {
  const wanted = opening;
  if (!wanted) return;
  if (Date.now() > wanted.until || currentPage() !== wanted.page) {
    opening = null;
    return;
  }
  const room = rooms.find((r) => r.peer === wanted.peer);
  if (!room) return;
  opening = null;
  navigate(`/chat?secure=${encodeURIComponent(room.roomId)}`);
}

function mirror(): void {
  const snap = secureSnapshot();
  batch(() => {
    secureRooms.value = snap.rooms;
    secureViewing.value = snap.viewing;
  });
  openStarted(snap.rooms);
}

type EndedEvent = Extract<SecureEvent, { kind: 'ended' }>;

/** What to tell this person about a room that ended ('' when they ended it themselves). */
export function endedText(event: EndedEvent, me: string): string {
  const peer = event.peer || event.by || '';
  const name = event.by || peer;
  const mine = Boolean(me) && event.by === me;
  switch (event.reason) {
    case 'closed':
      return mine ? '' : t('chat.secure.ended.closed', { name });
    case 'declined':
      return mine ? '' : t('chat.secure.ended.declined', { name });
    case 'offline': {
      const minutes = event.minutes || 30;
      return mine
        ? t('chat.secure.ended.offlineMe', { peer, minutes })
        : t('chat.secure.ended.offline', { peer, name, minutes });
    }
    case 'replaced':
      return mine ? '' : t('chat.secure.ended.replaced', { name });
    default:
      return t('chat.secure.ended.gone', { peer });
  }
}

function noteEnded(event: EndedEvent): void {
  const page = (globalThis as { __AIRD_CHAT_USER__?: unknown }).__AIRD_CHAT_USER__;
  const me = typeof page === 'string' ? page : '';
  const text = endedText(event, me);
  const own = Boolean(me) && event.by === me;
  const notes = new Map(secureEndedNotes.value);
  notes.set(event.roomId, text || t('chat.secure.ended.mine'));
  secureEndedNotes.value = notes;
  if (text && !own) toast({ message: text, tone: 'info' });
}

function refresh(): void {
  if (queued) return;
  queued = true;
  queueMicrotask(() => {
    queued = false;
    mirror();
  });
}

/** Load the engine once; it rejoins this tab's rooms. */
export function bootSecure(): Promise<boolean> {
  booted ??= (async () => {
    setSecureFailHandler((text) => {
      // A start that failed has no room coming.
      opening = null;
      toast({ message: text, tone: 'error' });
      return true;
    });
    onSecure((event) => {
      if (event.kind === 'status') secureStatus.value = event.text;
      else if (event.kind === 'typing') {
        secureTyping.value = event.roomId ? { roomId: event.roomId, from: event.from, until: Date.now() + TYPING_MS } : null;
      } else if (event.kind === 'ended') {
        noteEnded(event);
      } else if (event.kind === 'invites') {
        secureInvitesLoaded.value = true;
      }
      refresh();
    });
    const engine = await loadSecure();
    // Rooms first, so a room on screen never flashes as ended.
    mirror();
    secureReady.value = true;
    secureLoaded.value = engine !== null;
    return engine !== null;
  })();
  return booted;
}

/** Load the engine early when this tab already has rooms, so they survive moving between sections. */
export function bootSecureIfRooms(): void {
  if (hasSecureRooms()) void bootSecure();
}

async function engine() {
  await bootSecure();
  const found = secureEngine();
  if (!found) throw new Error(t('chat.secure.unavailable'));
  return found;
}

/** Invite someone (or reopen the room with them); the room opens as soon as the engine has it. */
export async function startSecure(peer: string): Promise<void> {
  const e = await engine();
  opening = { peer, until: Date.now() + OPEN_WAIT_MS, page: currentPage() };
  try {
    await e.start(peer);
  } catch (failure) {
    opening = null;
    throw failure;
  }
  mirror();
  // A new room: the server names it in a moment, and it opens then.
  if (waitingFor(peer)) toast({ message: t('chat.secure.invited', { name: peer }), tone: 'info' });
}

export async function secureAccept(roomId: string): Promise<void> {
  const e = await engine();
  await e.accept(roomId);
  navigate(`/chat?secure=${encodeURIComponent(roomId)}`);
}

export async function secureDecline(roomId: string): Promise<void> {
  const e = await engine();
  e.decline(roomId);
  refresh();
}

export async function secureEnd(roomId: string): Promise<void> {
  const e = await engine();
  e.end(roomId);
  refresh();
}

/** Show a room (the engine marks it seen and sends receipts while it's viewed). */
export async function secureShow(roomId: string): Promise<void> {
  const e = await engine();
  e.show(roomId);
  refresh();
}

export function secureClose(): void {
  secureEngine()?.closeView();
  secureStatus.value = '';
  refresh();
}
