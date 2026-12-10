// A searchable time-zone field: a button showing the zone, opening a search
// box over every zone ("kolkata", "india", "gmt+5:30").
import { useId, useMemo, useRef, useState } from 'preact/hooks';
import { FieldFrame } from '@kit/field';
import { Icon } from '@kit/icons';
import { moveActive, OptionList, optionId } from '@kit/options';
import { Popover } from '@kit/popover';
import { t } from '@shell';
import { searchZones, type ZoneInfo, zoneLabel } from './zones';

export interface ZoneFieldProps {
  label: string;
  value: string;
  onValue: (zone: string) => void;
  hint?: string;
  error?: string | null;
  disabled?: boolean;
}

export function ZoneField({ label, value, onValue, hint, error, disabled }: Readonly<ZoneFieldProps>) {
  const id = useId();
  const listId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const found = useMemo(() => (open ? searchZones(text) : []), [open, text]);

  const close = () => {
    setOpen(false);
    setText('');
    setActive(0);
  };
  const pick = (zone: ZoneInfo) => {
    onValue(zone.id);
    close();
    button.current?.focus();
  };

  return (
    <FieldFrame id={id} label={label} hint={hint} error={error}>
      <button
        ref={button}
        id={id}
        type="button"
        class="input kit-input bk-zone-button w-full"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="globe" size={16} class="opacity-70" />
        <span class="grow truncate text-start">{value ? zoneLabel(value) : t('booking.zone.none')}</span>
        <Icon name="chevron-down" size={16} />
      </button>
      <Popover anchor={button.current} open={open} onClose={close} role="dialog" label={label} matchWidth focus="input" class="bk-zone-popover">
        <div class="p-2">
          <input
            class="input input-sm kit-input w-full"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={found.length ? optionId(listId, active) : undefined}
            aria-label={t('booking.zone.search')}
            placeholder={t('booking.zone.search')}
            value={text}
            onInput={(event) => {
              setText(event.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              const next = moveActive(event.key, active, found.length);
              if (next !== null) {
                event.preventDefault();
                setActive(next);
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const zone = found[active];
                if (zone) pick(zone);
              }
            }}
          />
        </div>
        <OptionList
          id={listId}
          label={label}
          sections={[{ key: 'zones', heading: null, items: found }]}
          active={active}
          itemKey={(zone) => zone.id}
          onActive={setActive}
          onPick={pick}
          class="bk-zone-options"
          render={(zone) => (
            <>
              <span class="grow truncate">{zone.id.replaceAll('_', ' ')}</span>
              <span class="text-xs text-fg-muted tabular-nums">{zone.gmt}</span>
              {zone.id === value ? <Icon name="check" size={14} class="text-fg-accent" /> : null}
            </>
          )}
          status={found.length ? null : <p class="kit-picker-empty">{t('booking.zone.noMatch')}</p>}
        />
      </Popover>
    </FieldFrame>
  );
}
