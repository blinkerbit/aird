// Small pieces the Profile pages share: dates, error messages, copy rows.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { currentLanguage, registerBusy, t } from '@shell';
import { errorCode, errorNumber, errorStatus } from '../api';

/** A server timestamp ("2026-12-10 09:30:00", "…T09:30:00+00:00Z") as a Date, or null. */
export function parseStamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  let text = value.trim().replace(' ', 'T');
  if (/[+-]\d\d:\d\dZ$/.test(text)) text = text.slice(0, -1);
  if (/^\d{4}-\d\d-\d\d$/.test(text)) text += 'T00:00:00';
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(text)) text += 'Z';
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function dateText(value: string | null | undefined): string {
  const date = parseStamp(value);
  return date ? new Intl.DateTimeFormat(currentLanguage(), { dateStyle: 'medium' }).format(date) : '';
}

export function whenText(value: string | null | undefined): string {
  const date = parseStamp(value);
  return date ? new Intl.DateTimeFormat(currentLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(date) : '';
}

/** "3 minutes ago", "yesterday": for times that are usually recent. */
export function agoText(value: string | null | undefined, now = Date.now()): string {
  const date = parseStamp(value);
  if (!date) return '';
  const seconds = Math.round((date.getTime() - now) / 1000);
  const format = new Intl.RelativeTimeFormat(currentLanguage(), { numeric: 'auto' });
  const steps: readonly [Intl.RelativeTimeFormatUnit, number][] = [
    ['second', 60],
    ['minute', 60],
    ['hour', 24],
    ['day', 30],
  ];
  let amount = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(amount) < size) return unit === 'second' ? t('profile.justNow') : format.format(amount, unit);
    amount = Math.round(amount / size);
  }
  return dateText(value);
}

/** What went wrong, in words: the server's code when this page knows it, else a general line. */
export function problem(error: unknown): string {
  const status = errorStatus(error);
  const code = errorCode(error);
  const count = errorNumber(error);
  if (code) {
    const key = `profile.error.${code}` as const;
    const text = t(key, { count: count ?? 0 });
    if (text !== key) return text;
  }
  if (status === 429) return t('profile.error.too_many');
  if (status === undefined) return t('profile.error.offline');
  if (status >= 500) return t('profile.error.server');
  return t('profile.error.failed');
}

export async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: t('profile.copied', { what }), tone: 'success' });
  } catch {
    toast({ message: t('profile.copyFailed'), tone: 'error' });
  }
}

/** A value to copy into another app (an address, a server, a link). */
export function CopyRow({ label, value, hint }: Readonly<{ label: string; value: string; hint?: ComponentChildren }>) {
  return (
    <div class="settings-row profile-copy-row">
      <div class="profile-copy-main">
        <span class="profile-copy-label">{label}</span>
        <code class="profile-copy-value">{value}</code>
        {hint ? <span class="settings-hint">{hint}</span> : null}
      </div>
      <IconButton icon="copy" label={t('profile.copyNamed', { what: label })} variant="ghost" size="sm" onClick={() => copyText(value, label)} />
    </div>
  );
}

/** A line saying how something went, under the form that did it. */
export function Outcome({ error, done }: Readonly<{ error: string | null; done?: string | null }>) {
  if (error) {
    return (
      <p class="settings-error profile-outcome" role="alert">
        <Icon name="circle-alert" size={16} />
        <span>{error}</span>
      </p>
    );
  }
  if (done) {
    return (
      <p class="profile-outcome profile-outcome-done" role="status">
        <Icon name="circle-check" size={16} />
        <span>{done}</span>
      </p>
    );
  }
  return null;
}

/**
 * Forms here send with an async button (it shows busy, done or failed). Enter
 * in one of the form's fields presses that button, so both ways give the same
 * feedback and nothing is sent twice.
 */
export function useSubmitButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (event.key !== 'Enter' || event.isComposing || target?.tagName !== 'INPUT') return;
    event.preventDefault();
    ref.current?.click();
  };
  const onSubmit = (event: Event) => event.preventDefault();
  return { ref, onKeyDown, onSubmit };
}

/** Holds the shell's automatic reloads while `active`: typed input or a secret on screen would be lost. */
export function useHoldReloads(active: boolean): void {
  const held = useRef(active);
  held.current = active;
  useEffect(() => registerBusy(() => held.current), []);
}
