// The one peek and the one large viewer on the page, as signals, plus the
// hover timing that drives the peek. Kept apart from the components so a chip
// costs little: the host that draws them loads when first needed (the shell
// mounts it once; pages without the shell get one mounted on demand).
import { signal } from '@preact/signals';
import type { RefToken, ResolvedRef } from '@contracts/refs';
import { motionMs } from '../motion';

/** A pause before a hover opens the peek, so passing over chips doesn't flash cards. */
export const HOVER_OPEN_MS = 300;
/** With a peek open, a pause before it slides to the chip now under the pointer. */
export const HOVER_SWITCH_MS = 120;
/** How long the peek stays after the pointer leaves, to let it move from the chip into the card. */
export const HOVER_GRACE_MS = 250;

export interface PeekRequest {
  readonly id: number;
  readonly token: RefToken;
  /** The chip it grows from. */
  readonly anchor: HTMLElement;
  /** Clicked, tapped or opened with the keyboard: stays until closed. A hover peek closes when the pointer leaves. */
  readonly pinned: boolean;
  /** Opened from the keyboard: focus moves into the card. */
  readonly keyboard: boolean;
  /** Replaced another chip's peek while open (the card slides across). */
  readonly slid: boolean;
}

export interface ViewerRequest {
  readonly id: number;
  readonly item: ResolvedRef;
  /** What it grows from: the peek card, or the chip. */
  readonly origin: HTMLElement | null;
  /** The chip it shrinks back into when closed. */
  readonly chip: HTMLElement | null;
  /** Opened inside a view transition: the host names its box until it ends. */
  readonly transition: boolean;
}

export const peekState = signal<PeekRequest | null>(null);
export const viewerState = signal<ViewerRequest | null>(null);

let nextId = 1;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let hosts = 0;
let mounting: Promise<unknown> | null = null;

function clearTimers(): void {
  clearTimeout(openTimer);
  clearTimeout(closeTimer);
  openTimer = undefined;
  closeTimer = undefined;
}

/** The host counts itself while mounted. */
export function registerRefHost(): () => void {
  hosts += 1;
  return () => {
    hosts -= 1;
  };
}

/** A page without the shell's host (a guest page, a test) gets one, mounted on its own. */
function ensureHost(): void {
  if (hosts > 0 || mounting) return;
  mounting = import('./host')
    .then((module) => {
      if (hosts === 0) module.mountStandaloneRefHost();
    })
    .catch(() => undefined)
    .finally(() => {
      mounting = null;
    });
}

function show(token: RefToken, anchor: HTMLElement, pinned: boolean, keyboard: boolean): void {
  clearTimers();
  ensureHost();
  const was = peekState.peek();
  peekState.value = { id: nextId++, token, anchor, pinned, keyboard, slid: !!was && was.anchor !== anchor };
}

/** The pointer (a mouse) came onto a chip. */
export function hoverChip(anchor: HTMLElement, token: RefToken): void {
  clearTimeout(closeTimer);
  closeTimer = undefined;
  const open = peekState.peek();
  if (open?.anchor === anchor) return;
  // A peek someone clicked open stays put; hovering elsewhere doesn't take it away.
  if (open?.pinned) return;
  clearTimeout(openTimer);
  openTimer = setTimeout(() => show(token, anchor, false, false), open ? HOVER_SWITCH_MS : HOVER_OPEN_MS);
}

/** The pointer left a chip. */
export function leaveChip(anchor: HTMLElement): void {
  clearTimeout(openTimer);
  openTimer = undefined;
  const open = peekState.peek();
  if (!open || open.pinned || open.anchor !== anchor) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => closePeek(), HOVER_GRACE_MS);
}

/** The pointer came into the card: it stays. */
export function enterCard(): void {
  clearTimers();
}

/** The pointer left the card: a hover peek goes after the grace period. */
export function leaveCard(): void {
  const open = peekState.peek();
  if (!open || open.pinned) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => closePeek(), HOVER_GRACE_MS);
}

/**
 * A click, tap, Enter or Space on a chip: opens its peek and keeps it open; a
 * second press closes it. A peek opened by hovering is kept open instead.
 */
export function togglePeek(anchor: HTMLElement, token: RefToken, keyboard = false): void {
  const open = peekState.peek();
  if (open?.anchor === anchor) {
    clearTimers();
    if (open.pinned) closePeek();
    else peekState.value = { ...open, pinned: true, keyboard };
    return;
  }
  show(token, anchor, true, keyboard);
}

export function closePeek(): void {
  clearTimers();
  peekState.value = null;
}

/** Whether this chip's peek is the open one (reading it in a component subscribes). */
export function peekOpenOn(anchor: HTMLElement | null): boolean {
  const open = peekState.value;
  return !!anchor && open?.anchor === anchor;
}

// ── Peek → "Open large" and back: the browser's view transitions where there
// are any (the card grows into the large view, its title moving into place),
// else the dialog's own scale and fade. Never under reduced motion or Simple mode.

/** The names the card (or chip) and the large view share during a transition. */
export const VT_BOX = 'ref-peek';
export const VT_TITLE = 'ref-title';

type StartTransition = (update: () => Promise<void>) => { finished: Promise<void> };

function startTransition(update: () => Promise<void>): { finished: Promise<void> } | null {
  if (typeof document === 'undefined' || motionMs('medium') <= 0) return null;
  const start = (document as unknown as { startViewTransition?: StartTransition }).startViewTransition;
  if (typeof start !== 'function') return null;
  try {
    return start.call(document, update);
  } catch {
    return null;
  }
}

/** Give an element (and its title, marked data-ref-title) a transition name, or take it away. */
export function nameForTransition(el: Element | null, on: boolean): void {
  if (!(el instanceof HTMLElement)) return;
  if (on) el.style.setProperty('view-transition-name', VT_BOX);
  else el.style.removeProperty('view-transition-name');
  const title = el.querySelector<HTMLElement>('[data-ref-title], .kit-dialog-title');
  if (!title) return;
  if (on) title.style.setProperty('view-transition-name', VT_TITLE);
  else title.style.removeProperty('view-transition-name');
}

const drawnWaiters = new Map<number, () => void>();
let closedWaiter: (() => void) | null = null;
let viewerBox: (() => HTMLElement | null) | null = null;
/** Longest a transition waits for the large view to draw (its chunk may still be loading). */
const DRAW_WAIT_MS = 800;

/** The host: this viewer is on screen now. */
export function viewerDrawn(id: number): void {
  drawnWaiters.get(id)?.();
  drawnWaiters.delete(id);
}

/** The host: the viewer has finished closing. */
export function viewerClosed(): void {
  closedWaiter?.();
  closedWaiter = null;
}

/** The host: how to find the large view's box (for the closing transition). */
export function bindViewerBox(find: (() => HTMLElement | null) | null): void {
  viewerBox = find;
}

function waitDrawn(id: number): Promise<void> {
  return new Promise((done) => {
    drawnWaiters.set(id, done);
    setTimeout(done, DRAW_WAIT_MS);
  });
}

/**
 * Open the item's own full view over the page ("Open large", Shift+Enter on a
 * chip). `origin` is what it grows from (the peek card, or the chip); `chip`
 * is what it shrinks back into when closed.
 */
export function openRefViewer(item: ResolvedRef, origin: HTMLElement | null = null, chip: HTMLElement | null = origin): void {
  ensureHost();
  const id = nextId++;
  const from = origin?.isConnected ? origin : null;
  const go = (transition: boolean) => {
    clearTimers();
    peekState.value = null;
    viewerState.value = { id, item, origin: from, chip, transition };
  };
  if (from) {
    nameForTransition(from, true);
    const started = startTransition(async () => {
      nameForTransition(from, false);
      go(true);
      await waitDrawn(id);
    });
    if (started) {
      void started.finished.finally(() => nameForTransition(viewerBox?.() ?? null, false)).catch(() => undefined);
      return;
    }
    nameForTransition(from, false);
  }
  go(false);
}

/** Close the large view; it shrinks back into its chip where it can. */
export function closeRefViewer(): void {
  const open = viewerState.peek();
  if (!open) return;
  const box = viewerBox?.() ?? null;
  const chip = open.chip?.isConnected ? open.chip : null;
  if (box && chip) {
    nameForTransition(box, true);
    const started = startTransition(async () => {
      nameForTransition(box, false);
      const closed = new Promise<void>((done) => {
        closedWaiter = done;
        setTimeout(done, DRAW_WAIT_MS);
      });
      viewerState.value = null;
      await closed;
      nameForTransition(chip, true);
    });
    if (started) {
      void started.finished.finally(() => nameForTransition(chip, false)).catch(() => undefined);
      return;
    }
    nameForTransition(box, false);
  }
  viewerState.value = null;
}

/** Tests: close everything and forget the timers. */
export function resetRefUi(): void {
  clearTimers();
  peekState.value = null;
  viewerState.value = null;
}
