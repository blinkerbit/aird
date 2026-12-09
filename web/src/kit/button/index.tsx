import type { ButtonHTMLAttributes, ComponentChild, Ref, TargetedMouseEvent } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { pulse } from '../motion';
import { mergeRefs } from '../refs';
import { Tooltip } from '../tooltip';

export type ButtonVariant = 'primary' | 'secondary' | 'soft' | 'ghost' | 'danger' | 'link';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';
type Phase = 'idle' | 'busy' | 'done' | 'failed';

export interface ButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onClick' | 'size' | 'icon' | 'ref' | 'class' | 'className'> {
  class?: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  iconRight?: IconName;
  /** Shows the busy state for work started elsewhere. */
  busy?: boolean;
  /**
   * A handler that returns a promise shows a spinner while it runs, then a tick
   * or a cross for a moment, so every press gets visible feedback.
   */
  onClick?: (event: TargetedMouseEvent<HTMLButtonElement>) => unknown;
  /** Called when an async onClick fails (after the cross is shown). */
  onError?: (error: unknown) => void;
  block?: boolean;
  square?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

const VARIANT: Record<ButtonVariant, string> = {
  primary: 'btn-primary',
  secondary: 'kit-btn-secondary',
  soft: 'btn-soft btn-primary',
  ghost: 'btn-ghost',
  danger: 'btn-error',
  link: 'btn-link',
};
const SIZE: Record<ButtonSize, string> = { xs: 'btn-xs', sm: 'btn-sm', md: '', lg: 'btn-lg' };
const ICON_SIZE: Record<ButtonSize, number> = { xs: 14, sm: 16, md: 18, lg: 20 };
const SETTLE_MS = { done: 1200, failed: 1600 } as const;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as PromiseLike<unknown> | null)?.then === 'function';
}

export function Button(props: Readonly<ButtonProps>) {
  const {
    variant = 'secondary',
    size = 'md',
    icon,
    iconRight,
    busy = false,
    onClick,
    onError,
    block,
    square,
    class: className,
    children,
    type = 'button',
    ref: outerRef,
    ...rest
  } = props;
  const [phase, setPhase] = useState<Phase>('idle');
  const inner = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const settle = (next: 'done' | 'failed') => {
    setPhase(next);
    pulse(inner.current, next === 'done' ? 'success' : 'error');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPhase('idle'), SETTLE_MS[next]);
  };

  const shown: Phase = busy ? 'busy' : phase;

  const handleClick = (event: TargetedMouseEvent<HTMLButtonElement>) => {
    if (shown === 'busy') {
      event.preventDefault();
      return;
    }
    const result = onClick?.(event);
    if (isThenable(result)) {
      setPhase('busy');
      result.then(
        () => settle('done'),
        (error: unknown) => {
          settle('failed');
          onError?.(error);
        },
      );
    }
  };

  const iconSize = ICON_SIZE[size];
  let lead: ComponentChild = icon ? <Icon name={icon} size={iconSize} /> : null;
  if (shown === 'busy') lead = <span class="loading loading-spinner kit-btn-spinner" aria-hidden="true" />;
  else if (shown === 'done') lead = <Icon name="check" size={iconSize} />;
  else if (shown === 'failed') lead = <Icon name="x" size={iconSize} />;

  return (
    <button
      {...rest}
      ref={mergeRefs(inner, outerRef)}
      type={type}
      class={cx('btn kit-btn', VARIANT[variant], SIZE[size], block && 'btn-block', square && 'btn-square', className)}
      data-phase={shown}
      aria-busy={shown === 'busy' ? 'true' : undefined}
      onClick={handleClick}
    >
      {lead}
      {children}
      {iconRight ? <Icon name={iconRight} size={iconSize} /> : null}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'icon' | 'square' | 'iconRight'> {
  icon: IconName;
  /** Spoken name and tooltip. Required: an icon alone says nothing to a screen reader. */
  label: string;
  /** Shown in the tooltip, for example "E". */
  shortcut?: string;
  /** For toggle buttons. */
  pressed?: boolean;
  badge?: number | string;
}

export function IconButton(props: Readonly<IconButtonProps>) {
  const { icon, label, shortcut, pressed, badge, variant = 'ghost', size = 'sm', class: className, children, ...rest } = props;
  return (
    <Tooltip label={shortcut ? `${label} (${shortcut})` : label}>
      <Button
        {...rest}
        variant={variant}
        size={size}
        square
        icon={icon}
        // A visible count is part of the spoken name ("Notifications, 3").
        aria-label={badge ? t('core.a11y.withCount', { label, count: badge }) : label}
        aria-pressed={pressed === undefined ? undefined : pressed}
        class={cx('kit-icon-btn relative', pressed && 'btn-active', className)}
      >
        {children}
        {badge ? <span class="badge badge-primary badge-xs kit-badge">{badge}</span> : null}
      </Button>
    </Tooltip>
  );
}
