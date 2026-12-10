// The tracker the kept transfer engine reports to, as the Files section sees it.
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { activeTransfers, clearFinished, describeTransfer, onTransferSettled, resetTransfersForTests, retryTransfer, tracker, transfers, transfersWantOpen } from './tracker';

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

afterEach(() => resetTransfersForTests());

describe('the transfer tracker', () => {
  it('lists what the engine adds, with progress, and asks for the list to open', async () => {
    const before = transfersWantOpen.value;
    const id = tracker.addTransfer('report.pdf', 2048, 'upload', { status: 'queued', detail: 'Waiting for slot' });
    describeTransfer(id, { where: 'Work' });
    await flush();
    expect(transfersWantOpen.value).toBe(before + 1);
    expect(transfers.value).toMatchObject([{ id, name: 'report.pdf', direction: 'upload', status: 'queued', total: 2048, where: 'Work' }]);
    tracker.setTransferStatus(id, 'preparing', 'Starting…');
    tracker.updateProgress(id, 1024, 2048);
    await flush();
    expect(transfers.value[0]).toMatchObject({ status: 'active', loaded: 1024, detail: '' });
    expect(activeTransfers.value).toHaveLength(1);
    expect(tracker.hasActiveWork()).toBe(true);
  });

  it('keeps finished transfers until cleared, and tells listeners once', async () => {
    const settled = vi.fn();
    const stop = onTransferSettled(settled);
    onTestFinished(() => {
      stop();
    });
    const done = tracker.addTransfer('a.txt', 10, 'upload');
    const failed = tracker.addTransfer('b.txt', 10, 'download');
    tracker.completeTransfer(done);
    tracker.completeTransfer(done);
    tracker.failTransfer(failed, 'Quota exceeded');
    await flush();
    expect(settled).toHaveBeenCalledTimes(2);
    expect(transfers.value.map((item) => [item.status, item.error, item.loaded])).toEqual([
      ['done', '', 10],
      ['failed', 'Quota exceeded', 0],
    ]);
    expect(tracker.hasActiveWork()).toBe(false);
    clearFinished([done]);
    await flush();
    expect(transfers.value.map((item) => item.id)).toEqual([failed]);
  });

  it('cancels through the engine, and offers Try again only for a failed one that can', async () => {
    const cancel = vi.fn();
    const retry = vi.fn();
    const id = tracker.addTransfer('big.iso', 10, 'upload', { onCancel: cancel });
    await flush();
    expect(transfers.value[0]?.cancellable).toBe(true);
    tracker.cancelTransfer(id);
    await flush();
    expect(cancel).toHaveBeenCalledOnce();
    expect(transfers.value[0]).toMatchObject({ status: 'cancelled', cancellable: false, retryable: false });

    const other = tracker.addTransfer('c.txt', 10, 'upload');
    describeTransfer(other, { retry });
    tracker.failTransfer(other, 'Network error');
    await flush();
    expect(transfers.value.find((item) => item.id === other)?.retryable).toBe(true);
    expect(retryTransfer(other)).toBe(true);
    expect(retry).toHaveBeenCalledOnce();
    await flush();
    expect(transfers.value.some((item) => item.id === other)).toBe(false);
  });

  it('follows transfers named by an id of the caller\'s own (the old tracker\'s API)', async () => {
    const id = tracker.addTransfer('photo.jpg', 100, 'download', { externalId: 'od-1' });
    tracker.updateProgressByExternalId('od-1', 50, 100);
    await flush();
    expect(transfers.value[0]).toMatchObject({ id, loaded: 50 });
    tracker.completeByExternalId('od-1');
    await flush();
    expect(transfers.value[0]?.status).toBe('done');
  });
});
