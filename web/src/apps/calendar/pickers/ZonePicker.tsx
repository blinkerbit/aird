// A searchable time zone: type a city, region or offset ("kolkata", "gmt+5:30").
// Optionally "floating": the same clock time wherever you are.
import { useId, useMemo, useRef, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { flatOptions, moveActive, OptionList, optionId } from '@kit/options';
import type { OptionSection } from '@kit/options';
import { Popover } from '@kit/popover';
import { formatLocale, localTimeZone } from '@lib/time';
import { t } from '@shell';
import { zoneCity, zoneLongName } from '../format';
import { allZones, currentZoneName, formerZoneName, offsetLabel, zoneOffset } from '../model/time';

const FLOATING = '';
const SHOWN = 60;

interface ZoneRow {
  readonly zone: string;
  readonly label: string;
  readonly hint: string;
}

function rowFor(zone: string, locale: string): ZoneRow {
  if (zone === FLOATING) return { zone, label: t('calendar.zone.floating'), hint: t('calendar.zone.floatingHint') };
  return { zone, label: `${zoneCity(zone)} · ${offsetLabel(zone)}`, hint: `${zone} · ${zoneLongName(zone, locale)}` };
}

function matches(row: ZoneRow, words: readonly string[]): boolean {
  const text = `${row.zone} ${formerZoneName(row.zone) ?? ''} ${row.label} ${row.hint}`.toLowerCase().replaceAll('_', ' ');
  return words.every((word) => text.includes(word));
}

/** "Kolkata (GMT+05:30)" or "Floating" (by the zone's current name, whatever the browser calls it). */
export function zoneLabel(zone: string | null): string {
  return zone ? `${zoneCity(currentZoneName(zone))} (${offsetLabel(zone)})` : t('calendar.zone.floating');
}

/** The zone to hand back: this device's zone by the device's own name, so it still equals the automatic display zone. */
function picked(zone: string): string {
  const device = localTimeZone();
  return zone === currentZoneName(device) ? device : zone;
}

export interface ZonePickerProps {
  readonly value: string | null;
  readonly onChange: (zone: string | null) => void;
  /** Spoken name, also the button's tooltip. */
  readonly label: string;
  /** Offer "floating". */
  readonly allowFloating?: boolean;
  /** Offer "automatic" (follow this device), shown as the empty value. */
  readonly automaticLabel?: string;
  readonly size?: 'xs' | 'sm' | 'md';
}

/** The zone on the button: a zone, floating, or this device's zone ("Automatic · Kolkata"). */
function buttonText(value: string | null, automaticLabel: string | undefined): string {
  if (value !== null) return zoneLabel(value);
  return automaticLabel ? `${automaticLabel} · ${zoneLabel(localTimeZone())}` : zoneLabel(null);
}

export function ZonePicker({ value, onChange, label, allowFloating, automaticLabel, size = 'sm' }: Readonly<ZonePickerProps>) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const shown = buttonText(value, automaticLabel);
  return (
    <>
      <Button ref={button} size={size} variant="ghost" icon="globe" aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${shown}`} onClick={() => setOpen(!open)}>
        <span class="truncate">{shown}</span>
      </Button>
      {open ? (
        <ZoneSearch
          anchor={button.current}
          label={label}
          allowFloating={allowFloating}
          automaticLabel={automaticLabel}
          onClose={() => {
            setOpen(false);
            button.current?.focus();
          }}
          onPick={(zone) => {
            onChange(zone);
            setOpen(false);
            button.current?.focus();
          }}
        />
      ) : null}
    </>
  );
}

const AUTOMATIC = '\u0000auto';

function ZoneSearch({
  anchor,
  label,
  allowFloating,
  automaticLabel,
  onClose,
  onPick,
}: Readonly<{ anchor: HTMLElement | null; label: string; allowFloating?: boolean; automaticLabel?: string; onClose: () => void; onPick: (zone: string | null) => void }>) {
  const locale = formatLocale();
  const id = useId();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const all = useMemo(() => {
    const now = Date.now();
    return allZones()
      .map((zone) => rowFor(zone, locale))
      .sort((a, b) => zoneOffset(a.zone, now) - zoneOffset(b.zone, now) || a.label.localeCompare(b.label));
  }, [locale]);
  const sections = useMemo((): OptionSection<ZoneRow>[] => {
    const words = text.trim().toLowerCase().replaceAll('_', ' ').split(/\s+/).filter(Boolean);
    const extra: ZoneRow[] = [];
    if (automaticLabel) extra.push({ zone: AUTOMATIC, label: automaticLabel, hint: zoneLabel(localTimeZone()) });
    if (allowFloating) extra.push(rowFor(FLOATING, locale));
    const here = rowFor(currentZoneName(localTimeZone()), locale);
    const found = all.filter((row) => matches(row, words)).slice(0, SHOWN);
    return [
      { key: 'extra', heading: null, items: words.length ? extra.filter((row) => matches(row, words)) : [...extra, here] },
      { key: 'zones', heading: words.length ? null : t('calendar.zone.all'), items: found },
    ];
  }, [text, all, allowFloating, automaticLabel, locale]);
  const flat = flatOptions(sections);
  const pick = (row: ZoneRow | undefined) => {
    if (!row) return;
    if (row.zone === AUTOMATIC) onPick(null);
    else onPick(row.zone === FLOATING ? null : picked(row.zone));
  };
  return (
    <Popover anchor={anchor} open onClose={onClose} role="dialog" label={label} focus="input" placement="bottom-start" class="cal-zone-popover">
      <div class="flex flex-col gap-2 p-2">
        <input
          type="text"
          class="input input-sm kit-input w-full"
          aria-label={t('calendar.zone.search')}
          placeholder={t('calendar.zone.searchPlaceholder')}
          value={text}
          role="combobox"
          autoComplete="off"
          spellcheck={false}
          aria-controls={id}
          aria-expanded="true"
          aria-autocomplete="list"
          aria-activedescendant={flat.length ? optionId(id, active) : undefined}
          onInput={(event) => {
            setText(event.currentTarget.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            const next = moveActive(event.key, active, flat.length);
            if (next !== null) {
              event.preventDefault();
              setActive(next);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              pick(flat[active]);
            }
          }}
        />
        <OptionList<ZoneRow>
          id={id}
          label={label}
          sections={sections}
          active={active}
          itemKey={(row) => row.zone || 'floating'}
          onActive={setActive}
          onPick={pick}
          class="cal-zone-list"
          status={flat.length ? null : <p class="text-fg-muted p-2 text-sm">{t('calendar.zone.none')}</p>}
          render={(row) => (
            <span class="flex min-w-0 flex-col">
              <span class="truncate">{row.label}</span>
              <span class="text-fg-muted truncate text-xs">{row.hint}</span>
            </span>
          )}
        />
      </div>
    </Popover>
  );
}
