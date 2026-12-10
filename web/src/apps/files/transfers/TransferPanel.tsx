// The transfers panel: every upload and download with its progress, speed and
// time left, and Cancel, Try again or Open folder. It folds to a pill showing
// the overall progress, and stays until the finished ones are cleared.
import { useEffect } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { activeTransfers, cancelTransfer, clearFinished, retryTransfer, transfers, transfersWantOpen, type Transfer } from '@lib/legacy/transfers';
import { navigate } from '@shell';
import { folderLabel } from '../data/ops';
import { folderUrl } from '../data/refs';
import { closeTransfers, openTransfers, transfersFolded, transfersShown } from './state';

function finished(transfer: Transfer): boolean {
  return transfer.status === 'done' || transfer.status === 'failed' || transfer.status === 'cancelled';
}

function seconds(value: number): string {
  if (value < 60) return t('files.transfers.seconds', { count: Math.max(1, Math.round(value)) });
  if (value < 3600) return t('files.transfers.minutes', { count: Math.round(value / 60) });
  return t('files.transfers.hours', { count: Math.round(value / 360) / 10 });
}

/** The line under a transfer's name. */
export function transferLine(transfer: Transfer): string {
  switch (transfer.status) {
    case 'queued':
      return t('files.transfers.queued');
    case 'preparing':
      return transfer.detail || t('files.transfers.preparing');
    case 'browser':
      return t('files.transfers.browser');
    case 'done':
      return transfer.direction === 'upload' && transfer.total ? t('files.transfers.uploaded', { size: formatSize(transfer.total) }) : t('files.transfers.done');
    case 'failed':
      return transfer.error ? t('files.transfers.failedWhy', { reason: transfer.error }) : t('files.transfers.failed');
    case 'cancelled':
      return t('files.transfers.cancelled');
    default: {
      if (transfer.detail) return transfer.detail;
      const parts = [transfer.total ? t('files.transfers.of', { done: formatSize(transfer.loaded), total: formatSize(transfer.total) }) : formatSize(transfer.loaded)];
      if (transfer.speed > 0) {
        parts.push(t('files.transfers.speed', { speed: formatSize(transfer.speed) }));
        if (transfer.total > transfer.loaded) parts.push(t('files.transfers.left', { time: seconds((transfer.total - transfer.loaded) / transfer.speed) }));
      }
      return parts.join(' · ');
    }
  }
}

function percent(transfer: Transfer): number | null {
  if (transfer.status === 'done') return 100;
  if (!transfer.total) return null;
  return Math.min(100, Math.round((transfer.loaded / transfer.total) * 100));
}

function Row({ transfer }: Readonly<{ transfer: Transfer }>) {
  const done = percent(transfer);
  const upload = transfer.direction === 'upload';
  return (
    <li class="files-transfer" data-status={transfer.status}>
      <Icon name={upload ? 'arrow-up' : 'arrow-down'} size={16} class="files-transfer-icon" />
      <div class="files-transfer-main">
        <span class="files-transfer-name" title={transfer.name}>
          {transfer.name}
        </span>
        <span class="files-transfer-line">{transferLine(transfer)}</span>
        {finished(transfer) ? null : (
          <span
            class="files-transfer-bar"
            role="progressbar"
            aria-label={t('files.transfers.progress', { name: transfer.name })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={done ?? undefined}
          >
            <span class={done === null ? 'files-transfer-fill files-transfer-busy' : 'files-transfer-fill'} style={done === null ? undefined : { width: `${done}%` }} />
          </span>
        )}
      </div>
      <div class="files-transfer-actions">
        {transfer.retryable ? <IconButton icon="rotate-cw" label={t('files.transfers.retry')} onClick={() => retryTransfer(transfer.id)} /> : null}
        {upload && transfer.status === 'done' ? (
          <IconButton icon="folder-open" label={t('files.transfers.openFolder', { folder: folderLabel(transfer.where) })} onClick={() => navigate(folderUrl(transfer.where))} />
        ) : null}
        {transfer.cancellable ? <IconButton icon="x" label={t('files.transfers.cancel', { name: transfer.name })} onClick={() => cancelTransfer(transfer.id)} /> : null}
        {finished(transfer) ? <IconButton icon="x" label={t('files.transfers.remove', { name: transfer.name })} onClick={() => clearFinished([transfer.id])} /> : null}
      </div>
    </li>
  );
}

/** Overall progress of what is still running: 0–100, or null when sizes are unknown. */
function overall(list: readonly Transfer[]): number | null {
  const total = list.reduce((sum, transfer) => sum + transfer.total, 0);
  if (!total) return null;
  return Math.round((list.reduce((sum, transfer) => sum + Math.min(transfer.loaded, transfer.total), 0) / total) * 100);
}

function summarize(all: number, running: number, failed: number, progress: number | null): { summary: string; icon: string } {
  if (running) return { summary: t('files.transfers.running', { count: running, percent: progress ?? 0 }), icon: 'arrow-up-down' };
  if (failed) return { summary: t('files.transfers.someFailed', { count: failed }), icon: 'circle-alert' };
  return { summary: t('files.transfers.allDone', { count: all }), icon: 'circle-check' };
}

export function TransferPanel() {
  const list = transfers.value;
  const running = activeTransfers.value;
  const want = transfersWantOpen.value;
  useEffect(() => {
    if (want) openTransfers();
  }, [want]);

  if (!transfersShown.value || !list.length) return null;
  const progress = overall(running);
  const failed = list.filter((transfer) => transfer.status === 'failed').length;
  const { summary, icon } = summarize(list.length, running.length, failed, progress);

  if (transfersFolded.value) {
    return (
      <div class="files-transfers files-transfers-folded">
        <button type="button" class="files-transfers-pill" aria-expanded="false" onClick={openTransfers}>
          <Icon name={icon} size={16} />
          <span>{summary}</span>
          {running.length && progress !== null ? (
            <span class="files-transfers-pill-bar" aria-hidden="true">
              <span style={{ width: `${progress}%` }} />
            </span>
          ) : null}
        </button>
      </div>
    );
  }

  return (
    <section class="files-transfers" aria-label={t('files.transfers.title')}>
      <header class="files-transfers-head">
        <h2 class="files-transfers-title">{t('files.transfers.title')}</h2>
        <span class="files-transfers-summary" role="status">
          {summary}
        </span>
        <div class="files-transfers-tools">
          {list.length > running.length ? (
            <Button variant="ghost" size="xs" onClick={() => clearFinished()}>
              {t('files.transfers.clear')}
            </Button>
          ) : null}
          <IconButton icon="chevron-down" label={t('files.transfers.fold')} aria-expanded="true" onClick={() => (transfersFolded.value = true)} />
          {running.length ? null : <IconButton icon="x" label={t('files.transfers.close')} onClick={closeTransfers} />}
        </div>
      </header>
      <ul class="files-transfers-list">
        {list.map((transfer) => (
          <Row key={transfer.id} transfer={transfer} />
        ))}
      </ul>
    </section>
  );
}
