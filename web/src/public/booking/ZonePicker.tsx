// The guest's time zone: shown under the calendar, changed through a search
// over every zone the browser knows. It opens in place (no floating layer), so
// it works the same on a phone.
import { useId, useMemo, useRef, useState } from 'preact/hooks';
import { Icon } from '@kit/icons';
import { moveActive, OptionList, optionId } from '@kit/options';
import { t } from '@lib/i18n';
import { searchZones, type Zone, zoneLabel } from './zones';

export function ZonePicker({ zone, onZone }: Readonly<{ zone: string; onZone: (zone: string) => void }>) {
  const listId = useId();
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const found = useMemo(() => (open ? searchZones(text) : []), [open, text]);

  const close = () => {
    setOpen(false);
    setText('');
    setActive(0);
    toggle.current?.focus();
  };
  const pick = (picked: Zone) => {
    onZone(picked.id);
    close();
  };

  return (
    <div class="bk-zone">
      <button
        ref={toggle}
        type="button"
        class="bk-zone-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="globe" size={16} />
        <span>{t('public-booking.zone.shown', { zone: zoneLabel(zone) })}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={16} />
      </button>
      {open ? (
        <div id={panelId} class="bk-zone-panel">
          <input
            class="input input-sm kit-input w-full"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={found.length ? optionId(listId, active) : undefined}
            aria-label={t('public-booking.zone.search')}
            placeholder={t('public-booking.zone.search')}
            autoFocus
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
                const chosen = found[active];
                if (chosen) pick(chosen);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                close();
              }
            }}
          />
          <OptionList
            id={listId}
            label={t('public-booking.zone.list')}
            sections={[{ key: 'zones', heading: null, items: found }]}
            active={active}
            itemKey={(item) => item.id}
            onActive={setActive}
            onPick={pick}
            class="bk-zone-options"
            render={(item) => (
              <>
                <span class="grow truncate">{item.id.replaceAll('_', ' ')}</span>
                <span class="text-xs text-fg-muted tabular-nums">{item.gmt}</span>
                {item.id === zone ? <Icon name="check" size={14} class="text-fg-accent" /> : null}
              </>
            )}
            status={found.length ? null : <p class="px-2 py-1 text-sm text-fg-muted">{t('public-booking.zone.noMatch')}</p>}
          />
        </div>
      ) : null}
    </div>
  );
}
