// How an event looks in every view: its calendar's colour, and its state
// (declined and cancelled struck through, unanswered hatched, tentative dashed,
// free outlined, saving faded), plus a preview on hover.
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Icon } from '@kit/icons';
import { Popover } from '@kit/popover';
import { toneClass } from '@kit/tokens';
import { t } from '@shell';
import { useCal } from './context';
import { dayText, spanText, timeRange } from './format';
import type { Occurrence } from './model/occurrences';
import { placeName } from './model/links';
import { isRecurring } from './model/recur';

/** Class and data attributes for an event block. */
export function blockProps(occurrence: Occurrence): Record<string, string | undefined> {
  return {
    class: `cal-ev ${toneClass(occurrence.tone)}`,
    'data-status': occurrence.status === 'confirmed' ? undefined : occurrence.status,
    'data-answer': occurrence.myStatus ?? undefined,
    'data-free': occurrence.free ? '' : undefined,
    'data-pending': occurrence.pending ? '' : undefined,
    'data-copy': occurrence.copy ? occurrence.copy.kind : undefined,
  };
}

/** The title a block shows. */
export function blockTitle(occurrence: Occurrence): string {
  return occurrence.event.title || t('calendar.untitled');
}

/**
 * What a block is called. It starts with the words the block shows, in the
 * order it shows them, so voice control finds it by what people see (WCAG
 * 2.5.3, label in name); then what it doesn't show: the day and time, the
 * place, and its state. `shown` is the title alone unless the block says more.
 */
export function blockLabel(occurrence: Occurrence, zone: string, locale: string, shown?: readonly (string | null | undefined)[]): string {
  const lead = (shown ?? [blockTitle(occurrence)]).filter((part): part is string => typeof part === 'string' && part !== '');
  const timeShown = !occurrence.allDay && lead.includes(timeRange(occurrence.start, occurrence.end, zone, locale));
  const when = timeShown ? dayText(occurrence.start, occurrence.end, zone, locale) : spanText(occurrence, zone, locale);
  const rest = [when, placeName(occurrence.event), ...stateWords(occurrence)].filter((part) => part !== '' && !lead.some((item) => item.includes(part)));
  return [...lead, ...rest].join(', ');
}

/** A block's state in words: cancelled or tentative, my answer, repeating, saving. */
function stateWords(occurrence: Occurrence): string[] {
  const words: string[] = [];
  if (occurrence.status === 'cancelled') words.push(t('calendar.status.cancelled'));
  else if (occurrence.status === 'tentative') words.push(t('calendar.status.tentative'));
  if (occurrence.myStatus === 'needs-action') words.push(t('calendar.answer.mineNone'));
  else if (occurrence.myStatus === 'declined') words.push(t('calendar.answer.declined'));
  else if (occurrence.myStatus === 'tentative') words.push(t('calendar.answer.tentative'));
  if (isRecurring(occurrence.base)) words.push(t('calendar.repeats'));
  if (occurrence.pending) words.push(t('calendar.saving'));
  return words;
}

/** Small icons after the title: repeat, people, Aird item. */
export function BlockIcons({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const icons: string[] = [];
  if (occurrence.copy?.kind === 'meet') icons.push('video');
  else if (occurrence.copy) icons.push('list-checks');
  if (isRecurring(occurrence.base)) icons.push('repeat');
  if (Object.keys(occurrence.event.participants ?? {}).length > 1) icons.push('users');
  if (!icons.length) return null;
  return (
    <span class="cal-ev-icons" aria-hidden="true">
      {icons.map((name) => (
        <Icon key={name} name={name} size={12} />
      ))}
    </span>
  );
}

const PREVIEW_DELAY_MS = 450;

/** A preview card shown after hovering an event with a mouse. */
export function useHoverPreview(): {
  bind: (occurrence: Occurrence) => {
    onPointerEnter: (event: PointerEvent) => void;
    onPointerLeave: () => void;
    onPointerDown: () => void;
  };
  hide: () => void;
  element: ComponentChildren;
} {
  const [shown, setShown] = useState<{ occurrence: Occurrence; el: HTMLElement } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const hide = () => {
    clearTimeout(timer.current);
    setShown(null);
  };
  return {
    bind: (occurrence) => ({
      onPointerEnter: (event: PointerEvent) => {
        if (event.pointerType !== 'mouse' || event.buttons) return;
        const el = event.currentTarget as HTMLElement;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setShown({ occurrence, el }), PREVIEW_DELAY_MS);
      },
      onPointerLeave: hide,
      onPointerDown: hide,
    }),
    hide,
    element: shown ? <Preview occurrence={shown.occurrence} anchor={shown.el} onClose={hide} /> : null,
  };
}

function Preview({ occurrence, anchor, onClose }: Readonly<{ occurrence: Occurrence; anchor: HTMLElement; onClose: () => void }>) {
  const cal = useCal();
  const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
  const place = placeName(occurrence.event);
  return (
    <Popover anchor={anchor} open onClose={onClose} placement="right-start" role="tooltip" layer="tooltip" class="cal-preview">
      <div class={`cal-preview-body ${toneClass(occurrence.tone)}`}>
        <p class="font-semibold">{occurrence.event.title || t('calendar.untitled')}</p>
        <p class="text-sm">{spanText(occurrence, cal.zone, cal.locale)}</p>
        {place ? (
          <p class="text-fg-muted flex items-center gap-1 text-sm">
            <Icon name="map-pin" size={14} />
            <span class="truncate">{place}</span>
          </p>
        ) : null}
        {info ? (
          <p class="text-fg-muted flex items-center gap-1 text-sm">
            <span class="cal-dot" aria-hidden="true" />
            <span class="truncate">{info.name}</span>
          </p>
        ) : null}
        {occurrence.myStatus === 'needs-action' ? <p class="text-fg-warning text-sm">{t('calendar.answer.mineNone')}</p> : null}
      </div>
    </Popover>
  );
}
