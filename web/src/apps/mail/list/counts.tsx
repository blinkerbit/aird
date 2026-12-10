// Counts: "1–50 of 1,234" for the rows on screen, and a polite announcement
// for screen readers when a folder (or view, or search) has loaded.
import { useEffect, useRef, useState } from 'preact/hooks';
import { currentLanguage } from '@lib/i18n';
import { t } from '@shell';
import { plural } from '../i18n';

const format = (value: number) => value.toLocaleString(currentLanguage());

/** "1–50 of 1,234" (rows first..last of all); nothing until something is listed. */
export function rangeText(span: { readonly from: number; readonly to: number } | null, total: number): string | null {
  if (!span || !total) return null;
  return t('mail.list.range', { from: format(span.from), to: format(Math.min(span.to, total)), total: format(total) });
}

export function RangeLabel({ span, total }: Readonly<{ span: { readonly from: number; readonly to: number } | null; total: number }>) {
  const text = rangeText(span, total);
  if (!text) return null;
  return <span class="mail-list-range">{text}</span>;
}

/** What to say once a place has loaded: its name, how much is in it, how much is unread. */
export function loadedText(title: string, total: number, conversations: boolean, unread: number | undefined): string {
  const what = plural(conversations ? 'mail.noun.conversation' : 'mail.noun.message', total);
  const base = total ? t('mail.list.loaded', { title, what }) : t('mail.list.loadedEmpty', { title });
  return unread ? `${base} ${t('mail.list.loadedUnread', { count: unread })}` : base;
}

/** Says it once per place (route), when the first answer is in. */
export function LoadedAnnouncer({ place, loaded, text }: Readonly<{ place: string; loaded: boolean; text: string }>) {
  const [said, setSaid] = useState('');
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!loaded || last.current === place) return;
    last.current = place;
    setSaid(text);
  }, [place, loaded]);
  return (
    <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {said}
    </div>
  );
}
