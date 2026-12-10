// Uploads and downloads from Files, through the kept transfer engine: big
// files go up in ranged parts that pick up after a dropped connection, every
// transfer shows in the transfers panel, and the folder it lands in is read
// again when it is done.
import { getEngine } from '@engine';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { registerBusy } from '@shell';
import {
  activeTransfers,
  loadTransfers,
  retryTransfer,
  saveFile,
  tracker,
  transfers,
  type TransferEngine,
  type TransferOutcome,
} from '@lib/legacy/transfers';
import * as api from './api';
import { invalidate } from './folders';
import { commitDeletes, deletesPending, flushDeletes } from './ops';

/** The server's transfer settings are read again when older than this. */
const SETTINGS_MS = 10 * 60_000;
let settingsAt = 0;

async function freshSettings(engine: TransferEngine): Promise<void> {
  if (Date.now() - settingsAt < SETTINGS_MS) return;
  try {
    engine.applyStrategy(await getEngine().http.get<unknown>('/api/runtime-config'));
    settingsAt = Date.now();
  } catch {
    // The engine's defaults (or the last settings) still work.
  }
}

/** The engine with the server's current settings. */
export async function transferEngine(): Promise<TransferEngine> {
  const engine = await loadTransfers();
  await freshSettings(engine);
  watchPage();
  return engine;
}

// -- Folders read again when uploads land ------------------------------------------

const landed = new Set<string>();
let landTimer: ReturnType<typeof setTimeout> | undefined;

/** Many uploads into one folder read it once, shortly after the last. */
function landedIn(folder: string): void {
  landed.add(folder);
  clearTimeout(landTimer);
  landTimer = setTimeout(() => {
    const folders = [...landed];
    landed.clear();
    invalidate(folders);
  }, 400);
}

/** Upload one file into `folder` as `name`. Resolves when it is up, failed or cancelled. */
export async function uploadFile(file: File, folder: string, name: string): Promise<TransferOutcome> {
  const engine = await transferEngine();
  const outcome = await engine.upload({ file, folder, name });
  if (outcome === 'done') {
    landedIn(folder);
    // A folder upload makes folders on the way: the one above shows them.
    if (folder) landedIn(parentPath(folder));
  }
  return outcome;
}

/** Download one file into the browser's downloads. */
export async function downloadFile(path: string, name: string): Promise<TransferOutcome> {
  const engine = await transferEngine();
  return engine.download(path, name);
}

/** Download files and folders as one zip, made on the server; progress shows in the transfers panel. */
export async function downloadZip(paths: readonly string[], name: string): Promise<TransferOutcome> {
  const stop = new AbortController();
  const id = tracker.addTransfer(name, 0, 'download', { status: 'preparing', detail: t('files.transfers.zipping'), onCancel: () => stop.abort() });
  try {
    const blob = await api.downloadZip(paths, name, {
      signal: stop.signal,
      onProgress: (loaded, total) => {
        tracker.setTransferStatus(id, 'active');
        tracker.updateProgress(id, loaded, total ?? 0);
      },
    });
    tracker.updateProgress(id, blob.size, blob.size);
    await saveFile(blob, name);
    tracker.completeTransfer(id);
    return 'done';
  } catch (error) {
    const cancelled = stop.signal.aborted || (error instanceof Error && error.name === 'AbortError');
    if (cancelled) tracker.cancelTransfer(id);
    else tracker.failTransfer(id, error instanceof Error ? error.message : '');
    return cancelled ? 'cancelled' : 'failed';
  }
}

// -- The page around transfers ---------------------------------------------------------

/** Try every failed transfer that can be tried again. */
export function retryFailed(): number {
  let count = 0;
  for (const transfer of transfers.value) {
    if (transfer.retryable && retryTransfer(transfer.id)) count += 1;
  }
  return count;
}

const RETRY_SYNC = 'aird-transfer-retry';

interface SyncRegistration {
  readonly sync?: { register(tag: string): Promise<void> };
}

/**
 * Offline with transfers to finish: ask the service worker to wake the page
 * when the network is back (Background Sync, where the browser has it); it
 * posts 'aird-transfer-retry' and the failed ones are tried again. Elsewhere
 * the transfers panel's Try again does it.
 */
function askForRetry(): void {
  if (!activeTransfers.value.length && !transfers.value.some((transfer) => transfer.retryable)) return;
  void navigator.serviceWorker?.ready
    .then((registration) => (registration as unknown as SyncRegistration).sync?.register(RETRY_SYNC))
    .catch(() => undefined);
}

let watching = false;

/** Guard the page once transfers have started: leaving asks first, and the service worker's retry is heard. */
function watchPage(): void {
  if (watching) return;
  watching = true;
  addEventListener('beforeunload', (event) => {
    if (activeTransfers.value.length) event.preventDefault();
  });
  addEventListener('offline', askForRetry);
  navigator.serviceWorker?.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data;
    if (data && typeof data === 'object' && (data as { type?: unknown }).type === RETRY_SYNC) retryFailed();
  });
}

let pageHooked = false;

/**
 * Deletes still waiting out their Undo window are sent when the page is
 * hidden (switching apps on a phone may be the last chance), and as beacons
 * when it goes away. The shell's own reloads and service worker updates wait
 * while transfers run or a delete can still be undone.
 */
export function hookPageExit(): void {
  if (pageHooked) return;
  pageHooked = true;
  registerBusy(() => tracker.hasActiveWork() || deletesPending());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && deletesPending()) commitDeletes();
  });
  addEventListener('pagehide', flushDeletes);
}
