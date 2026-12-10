// Toasts: short messages at the bottom of the screen, with an optional action
// and Undo. One Toaster is mounted by the shell; anything may call toast().
import { signal } from '@preact/signals';
import { useEffect, useRef } from 'preact/hooks';
import type { ToastAction, ToastOptions } from '@contracts/ui';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { Layer } from '../layer';
import { enter, exit } from '../motion';

export interface ToastItem extends ToastOptions {
  id: number;
}

const DEFAULT_MS = 5000;
/**
 * How long a toast with Undo shows. A change that can't be taken back once
 * sent (a delete) is held this long: engine change()'s holdMs.
 */
export const UNDO_MS = 8000;
const MAX_VISIBLE = 3;

export const toasts = signal<readonly ToastItem[]>([]);
let nextId = 1;

/** Show a toast. Returns its id, for dismissToast(). */
export function toast(options: ToastOptions | string): number {
  const item: ToastItem = { ...(typeof options === 'string' ? { message: options } : options), id: nextId++ };
  toasts.value = [...toasts.value, item].slice(-10);
  return item.id;
}

export function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((item) => item.id !== id);
}

function lifetime(item: ToastItem): number {
  if (item.timeoutMs !== undefined) return item.timeoutMs;
  return item.undo ? UNDO_MS : DEFAULT_MS;
}

const TONE_ICON = { neutral: null, info: 'info', success: 'circle-check', warning: 'warning', error: 'circle-alert' } as const;
const MAX_BUTTONS = 2;

function buttonsOf(item: ToastItem): readonly ToastAction[] {
  return [...(item.action ? [item.action] : []), ...(item.actions ?? [])].slice(0, MAX_BUTTONS);
}

function ToastView({ item }: Readonly<{ item: ToastItem }>) {
  const ref = useRef<HTMLDivElement>(null);
  const remaining = useRef(lifetime(item));
  const started = useRef(0);
  const timer = useRef<number | undefined>(undefined);

  const close = async () => {
    clearTimeout(timer.current);
    await exit(ref.current, 'rise', 'fast');
    dismissToast(item.id);
  };
  const resume = () => {
    if (remaining.current <= 0) return;
    started.current = Date.now();
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void close(), remaining.current);
  };
  const pause = () => {
    if (!started.current) return;
    clearTimeout(timer.current);
    remaining.current -= Date.now() - started.current;
    started.current = 0;
  };

  useEffect(() => {
    enter(ref.current, 'rise', 'fast');
    if (lifetime(item) > 0) resume();
    return () => clearTimeout(timer.current);
  }, []);

  const undo = async () => {
    await close();
    try {
      await item.undo?.();
      toast({ message: t('core.toast.undone'), timeoutMs: 2500 });
    } catch {
      toast({ message: t('core.toast.undoFailed'), tone: 'error' });
    }
  };
  const runAction = async (action: ToastAction) => {
    await close();
    await action.run();
  };

  const tone = item.tone ?? 'neutral';
  const icon = TONE_ICON[tone];
  return (
    <div
      ref={ref}
      role={tone === 'error' ? 'alert' : 'status'}
      class={cx('kit-toast alert shadow-lg', tone !== 'neutral' && `alert-${tone}`)}
      data-tone={tone}
      onPointerEnter={pause}
      onPointerLeave={resume}
      onFocusIn={pause}
      onFocusOut={resume}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // Keep the press from also closing a dialog the toast sits in.
        event.preventDefault();
        event.stopPropagation();
        void close();
      }}
    >
      {icon ? <Icon name={icon} size={18} /> : null}
      <span class="kit-toast-message">{item.message}</span>
      <span class="flex items-center gap-1">
        {item.undo ? (
          <button type="button" class="btn btn-ghost btn-sm" onClick={() => void undo()}>
            {t('core.action.undo')}
          </button>
        ) : null}
        {buttonsOf(item).map((action) => (
          <button key={action.label} type="button" class="btn btn-ghost btn-sm" onClick={() => void runAction(action)}>
            {action.label}
          </button>
        ))}
        <button
          type="button"
          class="btn btn-ghost btn-sm btn-square"
          aria-label={t('core.action.close')}
          onClick={() => void close()}
        >
          <Icon name="x" size={16} />
        </button>
      </span>
    </div>
  );
}

/** The toast stack. The shell mounts one. */
export function Toaster() {
  const visible = toasts.value.slice(-MAX_VISIBLE);
  return (
    <Layer name="toast">
      <section class="kit-toaster" aria-label={t('core.toast.region')}>
        {visible.map((item) => (
          <ToastView key={item.id} item={item} />
        ))}
      </section>
    </Layer>
  );
}
