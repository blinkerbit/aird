// Shared states: loading, empty, error, offline. Every screen uses these, so
// people learn one look for "nothing here", "working" and "that failed".
import type { ComponentChildren } from 'preact';
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { Button } from '../button';
import { cx } from '../cx';
import { Icon } from '../icons';

export function Spinner({ size = 'md', label }: Readonly<{ size?: 'xs' | 'sm' | 'md' | 'lg'; label?: string }>) {
  return (
    <span
      class={cx('loading loading-spinner', `loading-${size}`)}
      role="status"
      aria-label={label ?? t('core.state.loading')}
    />
  );
}

export interface EmptyStateProps {
  icon?: IconName;
  title: string;
  body?: string;
  action?: ComponentChildren;
  class?: string;
}

export function EmptyState({ icon = 'inbox', title, body, action, class: className }: Readonly<EmptyStateProps>) {
  return (
    <div class={cx('kit-state flex flex-col items-center justify-center gap-2 p-8 text-center', className)}>
      <span class="kit-state-icon text-base-content/40">
        <Icon name={icon} size={40} strokeWidth={1.5} />
      </span>
      <p class="font-medium">{title}</p>
      {body ? <p class="max-w-sm text-sm text-fg-muted">{body}</p> : null}
      {action ? <div class="mt-2">{action}</div> : null}
    </div>
  );
}

export interface ErrorStateProps {
  title?: string;
  body?: string;
  /** Shows "Try again"; may return a promise (the button shows progress). */
  onRetry?: () => unknown;
  class?: string;
}

export function ErrorState({ title, body, onRetry, class: className }: Readonly<ErrorStateProps>) {
  return (
    <div role="alert" class={cx('kit-state flex flex-col items-center justify-center gap-2 p-8 text-center', className)}>
      <span class="text-fg-error">
        <Icon name="circle-alert" size={40} strokeWidth={1.5} />
      </span>
      <p class="font-medium">{title ?? t('core.error.generic')}</p>
      {body ? <p class="max-w-sm text-sm text-fg-muted">{body}</p> : null}
      {onRetry ? (
        <Button variant="soft" size="sm" icon="refresh" onClick={onRetry} class="mt-2">
          {t('core.action.retry')}
        </Button>
      ) : null}
    </div>
  );
}

/** Grey placeholder lines while content loads. */
export function Skeleton({ lines = 3, avatar = false, class: className }: Readonly<{ lines?: number; avatar?: boolean; class?: string }>) {
  return (
    <div class={cx('kit-skeleton flex gap-3 p-3', className)} aria-hidden="true">
      {avatar ? <div class="skeleton size-9 shrink-0 rounded-full" /> : null}
      <div class="flex flex-1 flex-col gap-2">
        {Array.from({ length: lines }, (_, index) => (
          <div key={index} class="skeleton h-3" style={{ width: `${index === lines - 1 ? 60 : 100 - index * 8}%` }} />
        ))}
      </div>
    </div>
  );
}

/** A strip shown while offline; `pending` counts changes waiting to be sent. */
export function OfflineBanner({ offline, pending = 0 }: Readonly<{ offline: boolean; pending?: number }>) {
  if (!offline) return null;
  return (
    <div role="status" class="kit-offline">
      <Icon name="wifi-off" size={16} />
      <span>{t('core.shell.offline')}</span>
      {pending > 0 ? <span class="kit-offline-pending">{t('core.state.pending', { count: pending })}</span> : null}
    </div>
  );
}
