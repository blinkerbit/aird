// Loading the kept transfer engine and driving it through its globals (mocked
// here; the e2e runs the real one against a staging Aird).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTransferStrategy, loadTransfers, maxFileSize } from './engine';
import { resetTransfersForTests, tracker, transfers } from './tracker';

interface Job {
  ttId: number | null;
  cancelled: boolean;
}

type FakeJob = { ttId: number | null; cancelled: boolean };

interface FakeManager {
  enqueued: { file: File; uploadDir: string; uploadName?: string; job: FakeJob }[];
  success: ((job: FakeJob) => void) | null;
  failure: ((job: FakeJob, error: unknown) => void) | null;
  downloads: string[];
  downloadResult: 'ok' | 'cancelled' | 'error';
}

const manager = vi.hoisted((): FakeManager => ({ enqueued: [], success: null, failure: null, downloads: [], downloadResult: 'ok' }));

vi.mock('@legacy/transfer-engine/scheduler.js', () => ({}));
vi.mock('@legacy/transfer-background.js', () => ({}));
vi.mock('@legacy/file-transfer-http.js', () => ({}));
vi.mock('@legacy/download-manager.js', () => ({}));
vi.mock('@legacy/transfer-manager.js', () => {
  const page = globalThis as unknown as { AirdTransferTracker: typeof tracker };
  Object.assign(globalThis, {
    AirdTransferManager: {
      enqueueUpload(options: { file: File; uploadDir: string; uploadName?: string }) {
        const ttId = page.AirdTransferTracker.addTransfer(options.uploadName ?? options.file.name, options.file.size, 'upload', { status: 'queued', onCancel: () => undefined });
        const job: Job = { ttId, cancelled: false };
        manager.enqueued.push({ ...options, job });
        return job;
      },
      pumpUploads(success: (job: Job) => void, failure: (job: Job, error: unknown) => void) {
        manager.success = success;
        manager.failure = failure;
      },
      downloadPath(path: string) {
        manager.downloads.push(path);
        if (manager.downloadResult === 'cancelled') return Promise.reject(new Error('cancelled'));
        if (manager.downloadResult === 'error') return Promise.reject(new Error('Download failed (500)'));
        return Promise.resolve();
      },
    },
  });
  return {};
});

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

afterEach(() => {
  resetTransfersForTests();
  manager.enqueued.length = 0;
  manager.downloads.length = 0;
  manager.downloadResult = 'ok';
});

describe('the transfer engine', () => {
  it('puts what the engine needs on the page, once', async () => {
    const engine = await loadTransfers();
    expect(await loadTransfers()).toBe(engine);
    const page = globalThis as unknown as { AirdCore: Record<string, unknown>; AirdTransferTracker: unknown; AirdRuntimeConfig: { getTransferStrategy(): { profile: string } } };
    expect(typeof page.AirdCore['apiFetch']).toBe('function');
    expect(typeof page.AirdCore['saveBlob']).toBe('function');
    expect(page.AirdTransferTracker).toBe(tracker);
    expect(page.AirdRuntimeConfig.getTransferStrategy().profile).toBe('open');
  });

  it('takes the server settings, keeping newer ones', () => {
    expect(applyTransferStrategy({ profile: 'cloudflare', revision: 3, maxFileSize: 5000, directUploadMaxBytes: 100 })).toBe(true);
    expect(maxFileSize()).toBe(5000);
    expect(applyTransferStrategy({ profile: 'open', revision: 2, maxFileSize: 1 })).toBe(false);
    expect(applyTransferStrategy({ profile: 'mystery', revision: 9 })).toBe(false);
    expect(maxFileSize()).toBe(5000);
  });

  it('settles each upload when it is done, failed or cancelled, and can try a failed one again', async () => {
    const engine = await loadTransfers();
    const file = new File(['hello'], 'hello.txt');
    const first = engine.upload({ file, folder: 'Work/Q1', name: 'greeting.txt' });
    const second = engine.upload({ file, folder: '' });
    const third = engine.upload({ file, folder: '' });
    expect(manager.enqueued.map((item) => [item.uploadDir, item.uploadName])).toEqual([
      ['Work/Q1', 'greeting.txt'],
      ['', 'hello.txt'],
      ['', 'hello.txt'],
    ]);
    const [one, two, three] = manager.enqueued.map((item) => item.job);
    manager.success?.(one!);
    manager.failure?.(two!, new Error('Quota exceeded'));
    tracker.cancelTransfer(three!.ttId!);
    await expect(first).resolves.toBe('done');
    await expect(second).resolves.toBe('failed');
    await expect(third).resolves.toBe('cancelled');
    await flush();
    const failed = transfers.value.find((item) => item.id === two!.ttId);
    expect(failed).toMatchObject({ status: 'failed', error: 'Quota exceeded', retryable: true });
    expect(transfers.value.find((item) => item.id === one!.ttId)?.where).toBe('Work/Q1');
  });

  it('downloads through the engine and says how it ended', async () => {
    const engine = await loadTransfers();
    await expect(engine.download('Work/a.pdf')).resolves.toBe('done');
    manager.downloadResult = 'cancelled';
    await expect(engine.download('Work/b.pdf')).resolves.toBe('cancelled');
    manager.downloadResult = 'error';
    await expect(engine.download('Work/c.pdf')).resolves.toBe('failed');
    expect(manager.downloads).toEqual(['Work/a.pdf', 'Work/b.pdf', 'Work/c.pdf']);
  });
});
