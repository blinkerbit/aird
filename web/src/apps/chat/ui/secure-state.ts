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

const TYPING_MS = 1600;
let booted: Promise<boolean> | null = null;
let queued = false;

function mirror(): void {
  const snap = secureSnapshot();
  batch(() => {
    secureRooms.value = snap.rooms;
    secureViewing.value = snap.viewing;
  });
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
      toast({ message: text, tone: 'error' });
      return true;
    });
    onSecure((event) => {
      if (event.kind === 'status') secureStatus.value = event.text;
      else if (event.kind === 'typing') {
        secureTyping.value = event.roomId ? { roomId: event.roomId, from: event.from, until: Date.now() + TYPING_MS } : null;
      } else if (event.kind === 'ended') {
        toast({ message: t('chat.secure.endedToast'), tone: 'info' });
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

export async function startSecure(peer: string): Promise<void> {
  const e = await engine();
  await e.start(peer);
  refresh();
  const room = secureSnapshot().rooms.find((r) => r.peer === peer);
  if (room) navigate(`/chat?secure=${encodeURIComponent(room.roomId)}`);
  else toast({ message: t('chat.secure.invited', { name: peer }), tone: 'info' });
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
