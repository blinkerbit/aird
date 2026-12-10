// Small pieces the Admin pages share: dates, error messages, outcome lines,
// copy rows, and the note on pages whose rules only count when the policy engine is on.
import type { ComponentChildren } from 'preact';
import { useRef } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { currentLanguage, navigate, t } from '@shell';
import { errorDetail, errorStatus } from './api';
import { flagOn, settings } from './state';

/** A server time ("2026-12-10T09:30:00+00:00", old "…+00:00Z", SQLite "2026-12-10 09:30:00") as a Date, or null. */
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

const CODE = /^[a-z0-9_]+$/;

/**
 * What went wrong, in words. The server sends a code ("username_taken"), a code
 * and what it is about ("number_range:port", "board_invalid:2"), "message:" and
 * Authentik's or the mail server's own words, or (the reused /admin/api/abac
 * calls) a sentence.
 */
export function problem(error: unknown): string {
  const detail = errorDetail(error);
  const status = errorStatus(error);
  const known = codeText(detail);
  if (known) return known;
  if (detail && !CODE.test(detail.split(':')[0] ?? '') && status !== undefined && status < 500) return detail;
  if (status === 429) return t('admin.error.too_many');
  if (status === undefined) return t('admin.error.offline');
  if (status >= 500) return t('admin.error.server');
  return t('admin.error.failed');
}

/** A reason code ("member_no_mailbox", "number_range:port", "message:…") in words, or null when unknown. */
export function codeText(detail: string): string | null {
  if (detail.startsWith('message:')) return detail.slice('message:'.length);
  const at = detail.indexOf(':');
  const code = at < 0 ? detail : detail.slice(0, at);
  if (!code || !CODE.test(code)) return null;
  const about = at < 0 ? '' : detail.slice(at + 1);
  const key = `admin.error.${code}` as const;
  const fieldKey = `admin.field.${about}` as const;
  const field = about ? t(fieldKey) : '';
  const text = t(key, { field: field === fieldKey ? about : field, count: Number(about) || 0 });
  return text === key ? null : text;
}

/** Toast what went wrong; give it to a button's onError. */
export function toastProblem(error: unknown): void {
  toast({ message: problem(error), tone: 'error' });
}

export async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: t('admin.copied', { what }), tone: 'success' });
  } catch {
    toast({ message: t('admin.copyFailed'), tone: 'error' });
  }
}

/** A value to copy into another app (a one-time password, a token, a mount command). */
export function CopyRow({ label, value, hint }: Readonly<{ label: string; value: string; hint?: ComponentChildren }>) {
  return (
    <div class="settings-row admin-copy-row">
      <div class="admin-copy-main">
        <span class="admin-copy-label">{label}</span>
        <code class="admin-copy-value">{value}</code>
        {hint ? <span class="settings-hint">{hint}</span> : null}
      </div>
      <IconButton icon="copy" label={t('admin.copyNamed', { what: label })} variant="ghost" size="sm" onClick={() => copyText(value, label)} />
    </div>
  );
}

/** A line saying how something went, under the form that did it. */
export function Outcome({ error, done }: Readonly<{ error: string | null; done?: string | null }>) {
  if (error) {
    return (
      <p class="settings-error admin-outcome" role="alert">
        <Icon name="circle-alert" size={16} />
        <span>{error}</span>
      </p>
    );
  }
  if (done) {
    return (
      <p class="admin-outcome admin-outcome-done" role="status">
        <Icon name="circle-check" size={16} />
        <span>{done}</span>
      </p>
    );
  }
  return null;
}

/** A warning line in a group (the mail server did not answer, a flag is off). */
export function Warning({ children }: Readonly<{ children: ComponentChildren }>) {
  return (
    <p class="settings-row settings-warning admin-warning" role="status">
      <Icon name="warning" size={16} />
      <span>{children}</span>
    </p>
  );
}

/**
 * Forms send with an async button (it shows busy, done or failed). Enter in one
 * of the form's fields presses that button, so both give the same feedback and
 * nothing is sent twice.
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

/** Run *work*; on failure show why in *setError* and fail the button too. */
export async function attempt<T>(setError: (text: string | null) => void, work: () => Promise<T>): Promise<T> {
  setError(null);
  try {
    return await work();
  } catch (failure) {
    setError(problem(failure));
    throw failure;
  }
}

/** On the access-policy pages: their rules decide nothing while the engine is off. */
export function EngineNote() {
  if (!settings.value || flagOn('abac_engine')) return null;
  return (
    <div class="settings-row settings-warning admin-warning" role="status">
      <Icon name="warning" size={16} />
      <span>{t('admin.engineOff')}</span>
      <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/admin/overview#flag-abac_engine')}>
        {t('admin.engineOffLink')}
      </Button>
    </div>
  );
}

/** Comma, space or line separated names, without repeats. */
export function splitNames(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((name) => name.trim()).filter(Boolean))];
}
