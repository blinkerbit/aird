// Small pieces the booking screens share.
import type { ComponentChildren } from 'preact';
import { IconButton } from '@kit/button';
import { cx } from '@kit/cx';
import { TextField } from '@kit/field';
import { useBreakpoint } from '@kit/layout';
import { EmptyState, Spinner } from '@kit/states';
import { navigate, t } from '@shell';

/** A list row that is a real link (opens in a new tab with Ctrl or the middle button). */
export function RowLink({ href, current, children }: Readonly<{ href: string; current?: boolean; children: ComponentChildren }>) {
  return (
    <a
      href={href}
      class={cx('booking-row', current && 'booking-row-current')}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  );
}

/** The top of an open item: Back on phones, the title, and its actions. */
export function DetailHeader({ title, sub, back, actions }: Readonly<{ title: ComponentChildren; sub?: ComponentChildren; back: string; actions?: ComponentChildren }>) {
  const phone = useBreakpoint() === 'phone';
  return (
    <header class="booking-detail-head">
      {phone ? <IconButton icon="arrow-left" label={t('booking.back')} variant="ghost" onClick={() => navigate(back)} /> : null}
      <div class="booking-detail-titles">
        <h2 class="booking-detail-title">{title}</h2>
        {sub ? <p class="booking-detail-sub">{sub}</p> : null}
      </div>
      {actions ? <div class="booking-detail-actions">{actions}</div> : null}
    </header>
  );
}

export function DetailLoading() {
  return (
    <div class="flex h-full items-center justify-center p-8">
      <Spinner label={t('booking.loading')} />
    </div>
  );
}

export function DetailMissing({ message, back }: Readonly<{ message: string; back: string }>) {
  const phone = useBreakpoint() === 'phone';
  return (
    <div class="booking-detail">
      {phone ? <IconButton icon="arrow-left" label={t('booking.back')} variant="ghost" onClick={() => navigate(back)} /> : null}
      <EmptyState icon="circle-help" title={message} />
    </div>
  );
}

export interface NumberFieldProps {
  label: string;
  value: number;
  onValue: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  hint?: string;
  error?: string | null;
  disabled?: boolean;
  class?: string;
}

/** A whole number within limits; what's typed stays as typed until it reads as a number. */
export function NumberField({ label, value, onValue, min, max, step = 1, unit, hint, error, disabled, class: className }: Readonly<NumberFieldProps>) {
  const outside = !Number.isFinite(value) || value < min || value > max;
  return (
    <TextField
      label={label}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={step}
      value={Number.isFinite(value) ? String(value) : ''}
      onValue={(text) => onValue(text.trim() === '' ? Number.NaN : Math.round(Number(text)))}
      hint={hint}
      error={error ?? (outside ? t('booking.error.range', { min, max }) : null)}
      disabled={disabled}
      trailing={unit ? <span class="text-sm text-fg-muted">{unit}</span> : undefined}
      class={className}
    />
  );
}

/** A titled block in an editor. */
export function Block({ title, description, children, class: className }: Readonly<{ title: string; description?: string; children: ComponentChildren; class?: string }>) {
  return (
    <section class={cx('booking-block', className)}>
      <h3 class="booking-block-title">{title}</h3>
      {description ? <p class="booking-block-description">{description}</p> : null}
      {children}
    </section>
  );
}
