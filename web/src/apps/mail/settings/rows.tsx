// Settings rows: one setting each, bound to its key, saved the moment it
// changes (account settings follow the person to every device; device ones
// stay in this browser). A "Saved" note confirms each change; a failed save
// puts the old value back and says so (setSetting in the shell).
import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { Check, Select, TextField, type ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { getSetting, setSetting, t, useSetting } from '@shell';

/** When the last change was saved (the page header shows "Saved" for a moment). */
export const savedAt = signal(0);

export async function saveSetting(key: string, value: unknown): Promise<void> {
  await setSetting(key, value);
  // setSetting puts the old value back (and says so) when the save fails.
  if (JSON.stringify(getSetting<unknown>(key)) === JSON.stringify(value)) savedAt.value = Date.now();
}

export function SavedNote() {
  const at = savedAt.value;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!at) return undefined;
    setShown(true);
    const timer = setTimeout(() => setShown(false), 2500);
    return () => clearTimeout(timer);
  }, [at]);
  return (
    <span class={`mail-settings-saved${shown ? ' is-shown' : ''}`} role="status" aria-live="polite">
      {shown ? (
        <>
          <Icon name="check" size={14} />
          {t('mail.settings.saved')}
        </>
      ) : null}
    </span>
  );
}

export function SettingsGroup({ title, hint, children, actions }: Readonly<{ title: string; hint?: string; children: ComponentChildren; actions?: ComponentChildren }>) {
  const id = useId();
  return (
    <section class="mail-settings-group" aria-labelledby={id}>
      <div class="mail-settings-group-head">
        <div>
          <h2 id={id} class="mail-settings-group-title">
            {title}
          </h2>
          {hint ? <p class="mail-settings-hint">{hint}</p> : null}
        </div>
        {actions ? <div class="mail-settings-group-actions">{actions}</div> : null}
      </div>
      <div class="mail-settings-rows">{children}</div>
    </section>
  );
}

export function SwitchSetting({ setting, label, hint, disabled }: Readonly<{ setting: string; label: string; hint?: string; disabled?: boolean }>) {
  const [value] = useSetting<boolean>(setting);
  return (
    <div class="mail-settings-row">
      <Check variant="switch" label={label} description={hint} checked={!!value} disabled={disabled} onChange={(on) => void saveSetting(setting, on)} />
    </div>
  );
}

export function ChoiceSetting<V extends string>({ setting, label, hint, options }: Readonly<{ setting: string; label: string; hint?: string; options: readonly ChoiceOption<V>[] }>) {
  const [value] = useSetting<V>(setting);
  return (
    <div class="mail-settings-row">
      <Select label={label} hint={hint} options={options} value={value} onChange={(next) => void saveSetting(setting, next)} />
    </div>
  );
}

/** A number choice shown as a menu (sizes, seconds): the values are strings to the menu. */
export function NumberChoiceSetting({ setting, label, hint, options }: Readonly<{ setting: string; label: string; hint?: string; options: readonly { value: number; label: string }[] }>) {
  const [value] = useSetting<number>(setting);
  const choices: ChoiceOption<string>[] = options.map((option) => ({ value: String(option.value), label: option.label }));
  return (
    <div class="mail-settings-row">
      <Select label={label} hint={hint} options={choices} value={String(value)} onChange={(next) => void saveSetting(setting, Number(next))} />
    </div>
  );
}

export function NumberSetting({ setting, label, hint, min, max, unit }: Readonly<{ setting: string; label: string; hint?: string; min: number; max: number; unit?: string }>) {
  const [value] = useSetting<number>(setting);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const number = Number.parseInt(draft, 10);
    setDraft(null);
    if (!Number.isFinite(number)) return;
    const clamped = Math.min(max, Math.max(min, number));
    if (clamped !== value) void saveSetting(setting, clamped);
  };
  return (
    <div class="mail-settings-row mail-settings-number">
      <TextField
        type="number"
        inputMode="numeric"
        label={label}
        hint={hint}
        value={draft ?? String(value)}
        min={min}
        max={max}
        onValue={setDraft}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
        trailing={unit ? <span class="mail-settings-unit">{unit}</span> : undefined}
        size="sm"
      />
    </div>
  );
}

/** Turns a list of ids into "on" checkboxes (hover actions, muted folders). */
export function toggleIn<T>(list: readonly T[], item: T, on: boolean): T[] {
  const rest = list.filter((entry) => entry !== item);
  return on ? [...rest, item] : rest;
}
