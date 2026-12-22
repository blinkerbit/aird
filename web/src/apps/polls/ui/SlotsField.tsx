// A time poll's options (the Planner): slots, each a date with a start and
// an end time, and an optional label ("At the office"). A new slot starts a day
// after the last one, at the same times. Times are this browser's zone; they
// go to the server as instants, plain even on an end-to-end poll (labels stay
// sealed there).
import { Button, IconButton } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { TextField } from '@kit/field';
import type { PlainDate, PlainTime } from '@lib/time';
import { addDays, compareTimes, localTimeZone, toInstant, todayIn, zonedParts } from '@lib/time';
import { t } from '@shell';
import type { PollRecord } from '../data/model';
import { LABEL_MAX, MAX_OPTIONS, MIN_OPTIONS, ms, newOptionId } from '../data/model';
import type { PollOptionInput } from '../data/store';

export interface SlotInput {
  readonly id: string;
  readonly date: PlainDate | null;
  readonly start: PlainTime | null;
  readonly end: PlainTime | null;
  readonly label: string;
}

const zone = localTimeZone();
const TEN = { hour: 10, minute: 0 };
const ELEVEN = { hour: 11, minute: 0 };

function slotAfter(last: SlotInput | undefined): SlotInput {
  const date = last?.date ? addDays(last.date, 1) : addDays(todayIn(zone), 1);
  return { id: newOptionId(), date, start: last?.start ?? TEN, end: last?.end ?? ELEVEN, label: '' };
}

/** The poll's slots as the form edits them (two fresh ones for a new poll). */
export function slotsOf(poll: PollRecord | null): SlotInput[] {
  const kept = (poll?.options ?? []).flatMap((option) => {
    const start = ms(option.startsAt);
    const end = ms(option.endsAt);
    if (start === null || end === null) return [];
    const from = zonedParts(start, zone);
    return [{ id: option.id, date: from.date, start: from.time, end: zonedParts(end, zone).time, label: option.label }];
  });
  if (kept.length) return kept;
  const first = slotAfter(undefined);
  return [first, slotAfter(first)];
}

/** The slots to send, or why they don't make a time poll. */
export function checkSlots(slots: readonly SlotInput[]): { readonly options: PollOptionInput[]; readonly error: string | null } {
  const options: PollOptionInput[] = [];
  const seen = new Set<string>();
  for (const slot of slots) {
    if (!slot.date || !slot.start || !slot.end) return { options, error: t('polls.slots.incomplete') };
    const start = toInstant(slot.date, slot.start, zone);
    // An end before the start runs past midnight.
    const endDate = compareTimes(slot.end, slot.start) > 0 ? slot.date : addDays(slot.date, 1);
    const end = toInstant(endDate, slot.end, zone);
    const key = `${start}-${end}`;
    if (seen.has(key)) return { options, error: t('polls.slots.same') };
    seen.add(key);
    options.push({ id: slot.id, label: slot.label.trim(), startsAt: new Date(start).toISOString(), endsAt: new Date(end).toISOString() });
  }
  return { options, error: options.length < MIN_OPTIONS ? t('polls.slots.needTwo') : null };
}

export function SlotsField({ slots, onChange }: Readonly<{ slots: readonly SlotInput[]; onChange: (next: SlotInput[]) => void }>) {
  const edit = (id: string, change: Partial<SlotInput>) => onChange(slots.map((slot) => (slot.id === id ? { ...slot, ...change } : slot)));
  return (
    <fieldset class="polls-form-options">
      <legend class="polls-form-legend">{t('polls.slots.legend')}</legend>
      <ol class="polls-form-option-list">
        {slots.map((slot, index) => (
          <li key={slot.id} class="polls-form-slot">
            <div class="polls-form-slot-when">
              <DateField label={t('polls.slots.date', { n: index + 1 })} value={slot.date} onValue={(date) => edit(slot.id, { date })} size="sm" />
              <TimeField label={t('polls.slots.start')} value={slot.start} onValue={(start) => edit(slot.id, { start })} size="sm" />
              <TimeField label={t('polls.slots.end')} value={slot.end} onValue={(end) => edit(slot.id, { end })} durationFrom={slot.start} size="sm" />
            </div>
            <div class="polls-form-slot-label">
              <TextField
                label={t('polls.slots.label', { n: index + 1 })}
                hideLabel
                placeholder={t('polls.slots.labelPlaceholder')}
                value={slot.label}
                onValue={(label) => edit(slot.id, { label })}
                maxLength={LABEL_MAX}
                size="sm"
                class="flex-1"
              />
              <IconButton
                icon="x"
                size="sm"
                variant="ghost"
                label={t('polls.slots.remove', { n: index + 1 })}
                disabled={slots.length <= MIN_OPTIONS}
                onClick={() => onChange(slots.filter((entry) => entry.id !== slot.id))}
              />
            </div>
          </li>
        ))}
      </ol>
      <Button size="sm" variant="ghost" icon="plus" disabled={slots.length >= MAX_OPTIONS} onClick={() => onChange([...slots, slotAfter(slots.at(-1))])}>
        {t('polls.slots.add')}
      </Button>
      <p class="polls-form-hint">{t('polls.slots.hint', { zone })}</p>
    </fieldset>
  );
}
