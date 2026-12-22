// Form fields: label, hint and error wired up for screen readers in one place.
import type { ComponentChildren, PartialInputHTMLAttributes, Ref, TextareaHTMLAttributes } from 'preact';
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { IconName } from '@contracts/ui';
import { t } from '@lib/i18n';
import { cx } from '../cx';
import { Icon } from '../icons';
import { mergeRefs } from '../refs';

interface FieldFrameProps {
  id: string;
  label: string;
  hideLabel?: boolean;
  hint?: string;
  error?: string | null;
  required?: boolean;
  /** A small button at the end of the label's line (ⓘ for the signs guide); not part of the label. */
  labelAction?: ComponentChildren;
  children: ComponentChildren;
  class?: string;
}

function hintId(id: string): string {
  return `${id}-hint`;
}
function errorId(id: string): string {
  return `${id}-error`;
}

/** aria-describedby for a field: its error when there is one (which replaces the hint), else its hint. */
export function describedBy(id: string, hint?: string, error?: string | null): string | undefined {
  if (error) return errorId(id);
  return hint ? hintId(id) : undefined;
}

export function FieldFrame({ id, label, hideLabel, hint, error, required, labelAction, children, class: className }: Readonly<FieldFrameProps>) {
  const labelEl = (
    <label for={id} class={cx('kit-field-label', hideLabel && 'sr-only')}>
      {label}
      {required ? (
        <span class="text-fg-error" aria-hidden="true">
          {' *'}
        </span>
      ) : null}
    </label>
  );
  return (
    <div class={cx('kit-field', error && 'kit-field-invalid', className)}>
      {labelAction && !hideLabel ? (
        <div class="kit-field-label-row">
          {labelEl}
          {labelAction}
        </div>
      ) : (
        labelEl
      )}
      {children}
      {hint && !error ? (
        <p id={hintId(id)} class="kit-field-hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId(id)} class="kit-field-error" role="alert">
          <Icon name="circle-alert" size={14} />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

type InputBase = Omit<PartialInputHTMLAttributes<HTMLInputElement>, 'class' | 'className' | 'size' | 'value' | 'onInput' | 'ref' | 'type' | 'label' | 'role' | 'list'>;

export interface TextFieldProps extends InputBase {
  label: string;
  hideLabel?: boolean;
  hint?: string;
  error?: string | null;
  value: string;
  onValue: (value: string) => void;
  type?: 'text' | 'email' | 'password' | 'search' | 'url' | 'tel' | 'number';
  icon?: IconName;
  /** Shows a clear button while there is text. */
  clearable?: boolean;
  /** Extra controls inside the field, after the text (a picker button, a unit). */
  trailing?: ComponentChildren;
  size?: 'sm' | 'md';
  class?: string;
  inputClass?: string;
  ref?: Ref<HTMLInputElement>;
}

export function TextField(props: Readonly<TextFieldProps>) {
  const {
    label,
    hideLabel,
    hint,
    error,
    value,
    onValue,
    type = 'text',
    icon,
    clearable,
    trailing,
    size = 'md',
    class: className,
    inputClass,
    ref: outerRef,
    id: givenId,
    required,
    ...rest
  } = props;
  const autoId = useId();
  const id = typeof givenId === 'string' ? givenId : autoId;
  const input = useRef<HTMLInputElement | null>(null);
  const [reveal, setReveal] = useState(false);
  const isPassword = type === 'password';
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={hint} error={error} required={!!required} class={className}>
      <div class={cx('input kit-input w-full', size === 'sm' && 'input-sm', error && 'input-error')}>
        {icon ? <Icon name={icon} size={16} class="opacity-60" /> : null}
        <input
          {...rest}
          ref={mergeRefs(input, outerRef)}
          id={id}
          // Preact types <input> as a union keyed on `type`; tsc can't match a
          // union-typed value against it, so narrow it (the linter disagrees).
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
          type={(isPassword && reveal ? 'text' : type) as 'text'}
          value={value}
          required={required}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy(id, hint, error)}
          class={cx('grow', inputClass)}
          onInput={(event) => onValue(event.currentTarget.value)}
        />
        {clearable && value ? (
          <button
            type="button"
            class="kit-input-btn"
            aria-label={t('core.action.clear')}
            onClick={() => {
              onValue('');
              input.current?.focus();
            }}
          >
            <Icon name="x" size={14} />
          </button>
        ) : null}
        {isPassword ? (
          <button
            type="button"
            class="kit-input-btn"
            aria-label={reveal ? t('core.action.hidePassword') : t('core.action.showPassword')}
            aria-pressed={reveal}
            onClick={() => setReveal((was) => !was)}
          >
            <Icon name={reveal ? 'eye-off' : 'eye'} size={16} />
          </button>
        ) : null}
        {trailing}
      </div>
    </FieldFrame>
  );
}

/** A search box: Escape clears it, and the clear button shows while there is text. */
export function SearchField(props: Readonly<Omit<TextFieldProps, 'type' | 'icon' | 'clearable'>>) {
  const { onKeyDown, onValue, value } = props;
  return (
    <TextField
      {...props}
      type="search"
      icon="search"
      clearable
      hideLabel={props.hideLabel ?? true}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && value) {
          event.preventDefault();
          event.stopPropagation();
          onValue('');
        }
        onKeyDown?.(event);
      }}
    />
  );
}

type AreaBase = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'class' | 'className' | 'value' | 'onInput' | 'ref' | 'label'>;

export interface TextAreaProps extends AreaBase {
  label: string;
  hideLabel?: boolean;
  hint?: string;
  error?: string | null;
  value: string;
  onValue: (value: string) => void;
  /** Grow with the text up to this many rows. */
  maxRows?: number;
  /** A small button at the end of the label's line (ⓘ for the signs guide). */
  labelAction?: ComponentChildren;
  class?: string;
  ref?: Ref<HTMLTextAreaElement>;
}

export function TextArea(props: Readonly<TextAreaProps>) {
  const { label, hideLabel, hint, error, value, onValue, maxRows = 12, labelAction, class: className, ref: outerRef, id: givenId, rows = 3, ...rest } = props;
  const autoId = useId();
  const id = typeof givenId === 'string' ? givenId : autoId;
  const area = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
    el.style.height = `${Math.min(el.scrollHeight, line * maxRows + 16)}px`;
  }, [value, maxRows]);
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={hint} error={error} labelAction={labelAction} class={className}>
      <textarea
        {...rest}
        ref={mergeRefs(area, outerRef)}
        id={id}
        rows={rows}
        value={value}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={describedBy(id, hint, error)}
        class={cx('textarea kit-textarea w-full', error && 'textarea-error')}
        onInput={(event) => onValue(event.currentTarget.value)}
      />
    </FieldFrame>
  );
}

export interface CheckProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  /** A switch reads as on/off; a checkbox as yes/no or part of a list. */
  variant?: 'checkbox' | 'switch';
  indeterminate?: boolean;
  size?: 'sm' | 'md';
  class?: string;
}

export function Check({ label, description, checked, onChange, disabled, variant = 'checkbox', indeterminate, size = 'md', class: className }: Readonly<CheckProps>) {
  const id = useId();
  const box = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.indeterminate = !!indeterminate;
  }, [indeterminate]);
  const control = variant === 'switch' ? 'toggle toggle-primary' : 'checkbox checkbox-primary';
  return (
    <div class={cx('kit-check', disabled && 'opacity-60', className)}>
      <input
        ref={box}
        id={id}
        type="checkbox"
        role={variant === 'switch' ? 'switch' : undefined}
        class={cx(control, size === 'sm' && (variant === 'switch' ? 'toggle-sm' : 'checkbox-sm'))}
        checked={checked}
        disabled={disabled}
        aria-describedby={description ? `${id}-desc` : undefined}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <label for={id} class="kit-check-text">
        <span>{label}</span>
        {description ? (
          <span id={`${id}-desc`} class="kit-check-description">
            {description}
          </span>
        ) : null}
      </label>
    </div>
  );
}

export interface ChoiceOption<V extends string> {
  value: V;
  label: string;
  description?: string;
  disabled?: boolean;
}

export function RadioGroup<V extends string>({ label, options, value, onChange, class: className }: Readonly<{ label: string; options: readonly ChoiceOption<V>[]; value: V; onChange: (value: V) => void; class?: string }>) {
  const name = useId();
  return (
    <fieldset class={cx('kit-radio-group', className)}>
      <legend class="kit-field-label">{label}</legend>
      {options.map((option) => {
        const id = `${name}-${option.value}`;
        return (
          <div key={option.value} class={cx('kit-check', option.disabled && 'opacity-60')}>
            <input
              id={id}
              type="radio"
              name={name}
              class="radio radio-primary radio-sm"
              checked={option.value === value}
              disabled={option.disabled}
              onChange={() => onChange(option.value)}
            />
            <label for={id} class="kit-check-text">
              <span>{option.label}</span>
              {option.description ? <span class="kit-check-description">{option.description}</span> : null}
            </label>
          </div>
        );
      })}
    </fieldset>
  );
}

export function Select<V extends string>({ label, hideLabel, hint, error, options, value, onChange, size = 'md', class: className }: Readonly<{ label: string; hideLabel?: boolean; hint?: string; error?: string | null; options: readonly ChoiceOption<V>[]; value: V; onChange: (value: V) => void; size?: 'sm' | 'md'; class?: string }>) {
  const id = useId();
  return (
    <FieldFrame id={id} label={label} hideLabel={hideLabel} hint={hint} error={error} class={className}>
      <select
        id={id}
        class={cx('select kit-select w-full', size === 'sm' && 'select-sm', error && 'select-error')}
        value={value}
        aria-invalid={error ? 'true' : undefined}
        aria-describedby={describedBy(id, hint, error)}
        onChange={(event) => onChange(event.currentTarget.value as V)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </FieldFrame>
  );
}
