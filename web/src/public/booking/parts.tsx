// Pieces every guest view uses: waiting, failing, and nothing to show.
import { isEngineError } from '@engine/guest';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';
import { explain } from './errors';

export function Loading() {
  return (
    <div class="bk-card bk-center" aria-busy="true">
      <Spinner label={t('public-booking.loading')} />
    </div>
  );
}

export function Missing({ body }: Readonly<{ body?: string }>) {
  return (
    <div class="bk-card bk-center">
      <span class="bk-done-icon bk-done-muted" aria-hidden="true">
        <Icon name="circle-help" size={28} />
      </span>
      <h1 class="bk-title">{t('public-booking.missing.title')}</h1>
      <p class="text-fg-muted">{body ?? t('public-booking.missing.body')}</p>
    </div>
  );
}

/** A view that couldn't load: gone for good, or worth another try. */
export function LoadFailed({ error, onRetry, host = '' }: Readonly<{ error: unknown; onRetry: () => void; host?: string }>) {
  if (isEngineError(error, 'not_found')) return <Missing />;
  return (
    <div class="bk-card bk-center" role="alert">
      <span class="bk-done-icon bk-done-error" aria-hidden="true">
        <Icon name="circle-alert" size={28} />
      </span>
      <h1 class="bk-title">{t('public-booking.failed.title')}</h1>
      <p class="text-fg-muted">{explain(error, host).message}</p>
      <Button variant="primary" icon="refresh" onClick={onRetry}>
        {t('public-booking.retry')}
      </Button>
    </div>
  );
}
