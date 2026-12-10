// What the kept transfer engine reports, as signals the Files section shows.
//
// The engine (aird/static/js/file-transfer-http.js, transfer-manager.js and
// download-manager.js) reports progress to `globalThis.AirdTransferTracker`. The
// old pages drew that as their own sidebar; the new app installs this tracker
// in its place, with the same methods, so the engine runs unchanged and every
// upload and download shows in one list.
//
// Unlike the old sidebar, finished and failed transfers stay listed until the
// person clears them (a failed upload offers Try again), and the list keeps
// the folder each upload went to.
import { batch, computed, signal, type ReadonlySignal } from '@preact/signals';

export type TransferDirection = 'upload' | 'download';

/**
 * queued: waiting for a free slot; preparing: starting, or paused (see paused);
 * active: moving bytes; browser: handed to the browser's own downloads;
 * done, failed, cancelled: finished.
 */
export type TransferStatus = 'queued' | 'preparing' | 'active' | 'browser' | 'done' | 'failed' | 'cancelled';

export interface Transfer {
  readonly id: number;
  readonly name: string;
  readonly direction: TransferDirection;
  /** Bytes; 0 while unknown. */
  readonly total: number;
  readonly loaded: number;
  readonly status: TransferStatus;
  /** Why it waits, in the engine's words ('Paused — waiting for network'), or ''. */
  readonly detail: string;
  /** What went wrong, for a failed one. */
  readonly error: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  /** Bytes a second over the last two seconds; 0 when not moving. */
  readonly speed: number;
  /** Uploads: the folder it goes to ('' the top). Downloads: the file's path. */
  readonly where: string;
  /** Whether Cancel does anything now. */
  readonly cancellable: boolean;
  /** Whether Try again is offered (a failed upload whose file is still in hand). */
  readonly retryable: boolean;
}

interface Item {
  transfer: Transfer;
  onCancel: (() => void) | null;
  retry: (() => void) | null;
  externalId: string | null;
  samples: { t: number; b: number }[];
}

export interface AddOptions {
  readonly status?: string;
  readonly detail?: string;
  readonly onCancel?: () => void;
  readonly externalId?: string;
}

/** The methods the engine calls, as on the old pages' AirdTransferTracker. */
export interface LegacyTracker {
  addTransfer(name: string, total: number, direction: string, options?: AddOptions): number;
  updateProgress(id: number, loaded: number, total?: number): void;
  setTransferStatus(id: number, status: string, detail?: string): void;
  setCancelHandler(id: number, cancel: (() => void) | null): void;
  completeTransfer(id: number): void;
  failTransfer(id: number, message?: string): void;
  cancelTransfer(id: number): void;
  removeTransfer(id: number): void;
  completeByExternalId(externalId: string): void;
  failByExternalId(externalId: string, message?: string): void;
  updateProgressByExternalId(externalId: string, loaded: number, total?: number): void;
  clearAll(): void;
  hasActiveWork(): boolean;
  openSidebar(): void;
  closeSidebar(): void;
}

const SPEED_WINDOW_MS = 2000;
const SAMPLE_MS = 250;

const items = new Map<number, Item>();
const list = signal<readonly Transfer[]>([]);
/** The transfer list should open (the engine asked, or a transfer started). */
const wantOpen = signal(0);
let nextId = 1;
let scheduled = false;
const settledListeners = new Set<(transfer: Transfer) => void>();

function publish(): void {
  scheduled = false;
  list.value = [...items.values()].map((item) => item.transfer);
}

/** Many progress calls a frame become one update. */
function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(publish);
}

function finished(status: TransferStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled';
}

function toStatus(raw: string): TransferStatus {
  switch (raw) {
    case 'queued':
    case 'preparing':
    case 'active':
    case 'browser':
    case 'done':
    case 'failed':
    case 'cancelled':
      return raw;
    case 'error':
      return 'failed';
    default:
      return 'active';
  }
}

function update(id: number, change: (item: Item) => Partial<Transfer>): Item | null {
  const item = items.get(id);
  if (!item) return null;
  const before = item.transfer;
  const merged: Transfer = { ...before, ...change(item) };
  const next: Transfer = {
    ...merged,
    cancellable: !finished(merged.status) && merged.status !== 'browser' && item.onCancel !== null,
    retryable: merged.status === 'failed' && item.retry !== null,
  };
  item.transfer = next;
  schedule();
  if (!finished(before.status) && finished(next.status)) {
    for (const listener of settledListeners) listener(next);
  }
  return item;
}

function speedOf(item: Item, loaded: number): number {
  const now = Date.now();
  const last = item.samples[item.samples.length - 1];
  if (!last || last.b !== loaded || now - last.t >= SAMPLE_MS) item.samples.push({ t: now, b: loaded });
  while (item.samples.length > 2 && (item.samples[0]?.t ?? now) < now - SPEED_WINDOW_MS) item.samples.shift();
  const first = item.samples[0];
  if (!first || now - first.t < 200) return item.transfer.speed;
  return Math.max(0, ((loaded - first.b) * 1000) / (now - first.t));
}

function byExternal(externalId: string): number | null {
  for (const [id, item] of items) if (item.externalId === externalId) return id;
  return null;
}

export const tracker: LegacyTracker = {
  addTransfer(name, total, direction, options = {}) {
    const id = nextId++;
    const status = toStatus(options.status ?? 'active');
    items.set(id, {
      transfer: {
        id,
        name: name || 'file',
        direction: direction === 'upload' ? 'upload' : 'download',
        total: total > 0 ? total : 0,
        loaded: 0,
        status,
        detail: options.detail ?? '',
        error: '',
        startedAt: Date.now(),
        finishedAt: null,
        speed: 0,
        where: '',
        cancellable: status !== 'browser' && Boolean(options.onCancel),
        retryable: false,
      },
      onCancel: options.onCancel ?? null,
      retry: null,
      externalId: options.externalId ?? null,
      samples: [],
    });
    wantOpen.value += 1;
    schedule();
    return id;
  },
  updateProgress(id, loaded, total) {
    update(id, (item) => {
      const moving = loaded > 0 && (item.transfer.status === 'preparing' || item.transfer.status === 'active');
      return {
        loaded: Math.max(0, loaded),
        total: total !== undefined && total > 0 ? total : item.transfer.total,
        speed: speedOf(item, loaded),
        ...(moving ? { status: 'active' as const, detail: item.transfer.detail === 'Starting…' ? '' : item.transfer.detail } : {}),
      };
    });
  },
  setTransferStatus(id, status, detail) {
    update(id, (item) => {
      const next = toStatus(status);
      const keptDetail = next === 'active' ? '' : item.transfer.detail;
      return { status: next, detail: detail ?? keptDetail, speed: next === 'active' ? item.transfer.speed : 0 };
    });
  },
  setCancelHandler(id, cancel) {
    const item = items.get(id);
    if (!item) return;
    item.onCancel = cancel;
    update(id, () => ({}));
  },
  completeTransfer(id) {
    const item = items.get(id);
    if (!item || finished(item.transfer.status)) return;
    item.onCancel = null;
    update(id, (current) => ({ status: 'done', loaded: Math.max(current.transfer.total, current.transfer.loaded), detail: '', speed: 0, finishedAt: Date.now() }));
  },
  failTransfer(id, message) {
    const item = items.get(id);
    if (!item || finished(item.transfer.status)) return;
    item.onCancel = null;
    update(id, () => ({ status: 'failed', error: message || '', detail: '', speed: 0, finishedAt: Date.now() }));
  },
  cancelTransfer(id) {
    const item = items.get(id);
    if (!item || finished(item.transfer.status)) return;
    const cancel = item.onCancel;
    item.onCancel = null;
    try {
      cancel?.();
    } catch {
      // The engine's own cancel failing leaves nothing to undo here.
    }
    update(id, () => ({ status: 'cancelled', detail: '', speed: 0, finishedAt: Date.now() }));
  },
  removeTransfer(id) {
    if (items.delete(id)) schedule();
  },
  completeByExternalId(externalId) {
    const id = byExternal(externalId);
    if (id !== null) tracker.completeTransfer(id);
  },
  failByExternalId(externalId, message) {
    const id = byExternal(externalId);
    if (id !== null) tracker.failTransfer(id, message);
  },
  updateProgressByExternalId(externalId, loaded, total) {
    const id = byExternal(externalId);
    if (id !== null) tracker.updateProgress(id, loaded, total);
  },
  clearAll() {
    items.clear();
    schedule();
  },
  hasActiveWork() {
    for (const item of items.values()) if (!finished(item.transfer.status)) return true;
    return false;
  },
  openSidebar() {
    wantOpen.value += 1;
  },
  closeSidebar() {
    // The list closes when the person closes it.
  },
};

// -- For the Files section -------------------------------------------------------

/** Every transfer this tab knows, oldest first. */
export const transfers: ReadonlySignal<readonly Transfer[]> = list;

/** Bumped each time the engine (or a new transfer) wants the list shown. */
export const transfersWantOpen: ReadonlySignal<number> = wantOpen;

/** Transfers still running or waiting. */
export const activeTransfers = computed(() => list.value.filter((transfer) => !finished(transfer.status)));

/** Note where an upload goes (or which file a download is), and how to try a failed one again. */
export function describeTransfer(id: number, details: { readonly where?: string; readonly retry?: (() => void) | null }): void {
  const item = items.get(id);
  if (!item) return;
  if (details.retry !== undefined) item.retry = details.retry;
  update(id, () => (details.where !== undefined ? { where: details.where } : {}));
}

/** Try a failed transfer again; it is replaced by the new one. */
export function retryTransfer(id: number): boolean {
  const item = items.get(id);
  if (item?.transfer.status !== 'failed' || !item.retry) return false;
  const retry = item.retry;
  items.delete(id);
  schedule();
  retry();
  return true;
}

export function cancelTransfer(id: number): void {
  tracker.cancelTransfer(id);
}

/** Drop finished transfers from the list (all of them, or the ones given). */
export function clearFinished(ids?: readonly number[]): void {
  batch(() => {
    for (const [id, item] of items) {
      if (finished(item.transfer.status) && (!ids || ids.includes(id))) items.delete(id);
    }
    schedule();
  });
}

/** Told once when a transfer finishes (done, failed or cancelled). */
export function onTransferSettled(listener: (transfer: Transfer) => void): () => void {
  settledListeners.add(listener);
  return () => settledListeners.delete(listener);
}

/** Tests: forget every transfer (listeners stay: the loaded engine keeps its own). */
export function resetTransfersForTests(): void {
  items.clear();
  nextId = 1;
  list.value = [];
  wantOpen.value = 0;
}
