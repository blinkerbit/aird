// The quick editor: a title for the picked time, in a small card by the
// pointer (a sheet on phones). "More options" opens the full editor.
import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Popover } from '@kit/popover';
import type { Anchor } from '@kit/popover';
import { t, useMe } from '@shell';
import { useCal } from './context';
import type { Slot } from './context';
import { createEvent } from './data';
import { newDraft, newEvent } from './draft';
import type { Draft } from './draft';
import { spanText } from './format';
import { report } from './ops';

export interface QuickCreateProps {
  readonly slot: Slot;
  readonly anchor: Anchor | null;
  readonly onClose: () => void;
  readonly onMore: (draft: Draft) => void;
}

export function QuickCreate({ slot, anchor, onClose, onMore }: Readonly<QuickCreateProps>) {
  const cal = useCal();
  const me = useMe();
  const [title, setTitle] = useState('');
  const [calendarKey, setCalendarKey] = useState(cal.defaultCalendar?.key ?? '');
  const writable = [...cal.calendars.values()].filter((item) => item.writeAll || item.writeOwn);
  const options: ChoiceOption<string>[] = writable.map((item) => ({ value: item.key, label: item.shared ? `${item.name} · ${item.accountName}` : item.name }));
  const info = cal.calendars.get(calendarKey);
  const draft = (): Draft => ({ ...newDraft(slot, cal.zone, info ?? null), title });

  async function save() {
    if (!info) throw new Error('no calendar');
    const address = me?.mail.primary ?? null;
    const handle = createEvent(info.account, newEvent(draft(), { displayZone: cal.zone, me: address ? { address, name: me?.user.displayName ?? '' } : null }));
    report([handle], t('calendar.saved'));
    await handle.queued;
    onClose();
  }

  const body: ComponentChildren = (
    <form
      class="cal-quick flex flex-col gap-3 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void save().catch(() => undefined);
      }}
    >
      <TextField label={t('calendar.editor.title')} hideLabel placeholder={t('calendar.quick.placeholder')} value={title} onValue={setTitle} autoFocus />
      <p class="text-fg-muted text-sm">{spanText(slot, cal.zone, cal.locale)}</p>
      {options.length > 1 ? <Select<string> label={t('calendar.editor.calendar')} size="sm" options={options} value={calendarKey} onChange={setCalendarKey} /> : null}
      {options.length === 0 ? <p class="text-fg-error text-sm">{t('calendar.editor.noCalendar')}</p> : null}
      <div class="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => onMore(draft())}>
          {t('calendar.quick.more')}
        </Button>
        <Button size="sm" variant="primary" disabled={!info} onClick={save} onError={() => undefined}>
          {t('calendar.editor.save')}
        </Button>
      </div>
      {/* Lets Enter in the title save; the Save above is the one people (and screen readers) use. */}
      <button type="submit" class="sr-only" tabIndex={-1} aria-hidden="true">
        {t('calendar.editor.save')}
      </button>
    </form>
  );

  if (cal.size === 'phone' || !anchor) {
    return (
      <Dialog open onClose={onClose} title={t('calendar.newEvent')} variant="sheet" size="sm">
        {body}
      </Dialog>
    );
  }
  return (
    <Popover anchor={anchor} open onClose={onClose} role="dialog" label={t('calendar.newEvent')} focus="input" placement="right-start" class="cal-quick-popover">
      {body}
    </Popover>
  );
}
