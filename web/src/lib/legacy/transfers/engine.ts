// The kept transfer engine (aird/static/js/file-transfer-http.js and the scripts
// it leans on), loaded on first use. It keeps its behaviour and wire formats:
// one POST /upload for small files, parallel ranged sessions
// (/api/upload/range/*) for large ones, parallel Range downloads, pausing
// while the tab is hidden or offline, and the server's transfer settings
// (/api/runtime-config). Progress goes to the signals in ./tracker.
//
//   const engine = await loadTransfers();
//   engine.applyStrategy(await http.get('/api/runtime-config'));
//   const outcome = await engine.upload({ file, folder: 'Work', name: 'a.pdf' });
//
// The old pages' own pieces are not loaded: their sidebar (this app shows the
// tracker's list instead), and runtime-config.js's socket (the Files section
// reads /api/runtime-config before each batch instead).
import { apiFetch } from '@legacy/core/http.js';
import { escapeCssAttrValue, escapeHtml } from '@legacy/core/dom-safe.js';
import { saveBlob } from '@legacy/core/download.js';
import { formatBytes } from '@legacy/core/format.js';
import { chunkRangeCovered, isPauseError, isRetryableError } from '@legacy/core/net-utils.js';
import { getXSRFToken } from '@legacy/core/xsrf.js';
import { describeTransfer, onTransferSettled, tracker, type Transfer } from './tracker';

export type TransferOutcome = 'done' | 'failed' | 'cancelled';

export interface UploadItem {
  readonly file: File;
  /** The folder it goes into, from the person's top folder ('' the top); made when missing. */
  readonly folder: string;
  /** The name it gets there (default: the file's own). */
  readonly name?: string;
}

export interface TransferEngine {
  /** The server's transfer settings (GET /api/runtime-config) for transfers started from now on. */
  applyStrategy(strategy: unknown): boolean;
  /** Queue an upload. Resolves when it is uploaded, failed or cancelled (never rejects). */
  upload(item: UploadItem): Promise<TransferOutcome>;
  /** Download one file into the browser's downloads (or a file the person picks, where browsers ask). */
  download(path: string, name?: string): Promise<TransferOutcome>;
}

interface LegacyJob {
  readonly ttId: number | null;
  readonly cancelled: boolean;
}

interface LegacyManager {
  enqueueUpload(options: { file: File; uploadDir: string; uploadName?: string }): LegacyJob;
  pumpUploads(onEachSuccess: (job: LegacyJob) => void, onEachError: (job: LegacyJob, error: unknown) => void): void;
  downloadPath(path: string, label?: string): Promise<void>;
}

type Strategy = Readonly<Record<string, unknown>> & { readonly profile: string; readonly revision: number };

interface Page {
  AirdCore?: Record<string, unknown>;
  AirdTransferTracker?: unknown;
  AirdRuntimeConfig?: unknown;
  AirdTransferManager?: Partial<LegacyManager>;
  __BROWSE_CONFIG?: Record<string, unknown>;
}

const page = globalThis as unknown as Page;
const PROFILES = new Set(['cloudflare', 'wireguard', 'open']);

function config(): Record<string, unknown> {
  page.__BROWSE_CONFIG ??= {};
  return page.__BROWSE_CONFIG;
}

function normalise(value: unknown): Strategy | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const profile = (typeof raw['profile'] === 'string' ? raw['profile'] : '').toLowerCase();
  if (!PROFILES.has(profile)) return null;
  return { ...raw, profile, revision: Math.max(0, Number(raw['revision']) || 0) };
}

const positive = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

/** runtime-config.js's applyStrategy: newer settings win; in-flight jobs keep theirs. */
function applyStrategy(value: unknown): boolean {
  const next = normalise(value);
  if (!next) return false;
  const cfg = config();
  const previous = normalise(cfg['transferStrategy']);
  if ((previous?.revision ?? 0) > next.revision) return false;
  cfg['transferStrategy'] = Object.freeze({ ...next });
  cfg['maxFileSize'] = positive(next['maxFileSize']) ?? cfg['maxFileSize'];
  cfg['largeFileThreshold'] = positive(next['directUploadMaxBytes']) ?? cfg['largeFileThreshold'];
  cfg['rangeChunkBytes'] = positive(next['rangeChunkBytes']) ?? cfg['rangeChunkBytes'];
  cfg['rangeUploadConcurrency'] = positive(next['rangeUploadConcurrency']) ?? cfg['rangeUploadConcurrency'];
  cfg['rangeDownloadConcurrency'] = positive(next['rangeDownloadConcurrency']) ?? cfg['rangeDownloadConcurrency'];
  cfg['rangePipelineDepth'] = positive(next['rangePipelineDepth']) ?? cfg['rangePipelineDepth'];
  return true;
}

function getTransferStrategy(): Strategy {
  return Object.freeze({
    ...(normalise(config()['transferStrategy']) ?? { profile: 'open', revision: 0, uploadTransport: 'adaptive', downloadTransport: 'adaptive' }),
  });
}

/** What the engine's scripts expect on the page before they run. */
function preparePage(): void {
  const core = page.AirdCore ?? {};
  const helpers: Record<string, unknown> = { apiFetch, getXSRFToken, saveBlob, isRetryableError, isPauseError, chunkRangeCovered, formatBytes, escapeHtml, escapeCssAttrValue };
  for (const [name, helper] of Object.entries(helpers)) core[name] ??= helper;
  page.AirdCore = core;
  page.AirdTransferTracker = tracker;
  page.AirdRuntimeConfig = { applyStrategy, getTransferStrategy, refresh: () => Promise.resolve(), start: () => undefined };
  config();
}

function isManager(value: Partial<LegacyManager> | undefined): value is LegacyManager {
  return typeof value?.enqueueUpload === 'function' && typeof value.pumpUploads === 'function' && typeof value.downloadPath === 'function';
}

function outcomeOf(transfer: Transfer): TransferOutcome {
  if (transfer.status === 'done' || transfer.status === 'failed') return transfer.status;
  return 'cancelled';
}

function isCancel(error: unknown): boolean {
  return error instanceof Error && (error.message === 'cancelled' || error.name === 'AbortError');
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '';
}

async function load(): Promise<TransferEngine> {
  preparePage();
  // In order: file-transfer-http.js reads the scheduler when it runs.
  await import('@legacy/transfer-engine/scheduler.js');
  await import('@legacy/transfer-background.js');
  await import('@legacy/file-transfer-http.js');
  await import('@legacy/transfer-manager.js');
  await import('@legacy/download-manager.js');
  const manager = page.AirdTransferManager;
  if (!isManager(manager)) throw new Error('The transfer engine did not load');

  const waiting = new Map<number, (outcome: TransferOutcome) => void>();
  const settle = (id: number | null, outcome: TransferOutcome) => {
    if (id === null) return;
    const resolve = waiting.get(id);
    waiting.delete(id);
    resolve?.(outcome);
  };
  onTransferSettled((transfer: Transfer) => settle(transfer.id, outcomeOf(transfer)));
  const onSuccess = (job: LegacyJob) => {
    if (job.ttId === null) return;
    tracker.completeTransfer(job.ttId);
    settle(job.ttId, 'done');
  };
  const onError = (job: LegacyJob, error: unknown) => {
    if (job.ttId === null) return;
    if (isCancel(error)) tracker.cancelTransfer(job.ttId);
    else tracker.failTransfer(job.ttId, messageOf(error));
  };

  const engine: TransferEngine = {
    applyStrategy,
    upload(item) {
      const name = item.name ?? item.file.name;
      const job = manager.enqueueUpload({ file: item.file, uploadDir: item.folder, uploadName: name });
      const id = job.ttId;
      if (id === null) return Promise.resolve('failed');
      const done = new Promise<TransferOutcome>((resolve) => waiting.set(id, resolve));
      describeTransfer(id, { where: item.folder, retry: () => void engine.upload(item) });
      manager.pumpUploads(onSuccess, onError);
      return done;
    },
    async download(path, name) {
      try {
        await manager.downloadPath(path, name);
        return 'done';
      } catch (error) {
        return isCancel(error) ? 'cancelled' : 'failed';
      }
    },
  };
  return engine;
}

let loading: Promise<TransferEngine> | null = null;

/** The engine, loaded once a page. Rejects when its scripts could not load (offline on first use). */
export function loadTransfers(): Promise<TransferEngine> {
  loading ??= load().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

/** The largest file the server takes, as the last settings said (0: no limit known). */
export function maxFileSize(): number {
  return positive(config()['maxFileSize']) ?? 0;
}

export { applyStrategy as applyTransferStrategy };

/**
 * Save bytes made in the page (a zip) as a download: where the browser lets
 * the person choose, a save dialog; otherwise the browser's downloads.
 * Rejects with an AbortError when the person cancels the save dialog.
 */
export function saveFile(blob: Blob, name: string): Promise<void> {
  return saveBlob(blob, name);
}
