// A calendar's settings: name, colour, description, whether it counts for
// free/busy, default reminders, and who it's shared with (free/busy only,
// read, read & write, or manager).
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog } from '@kit/dialog';
import { SearchField, Select, TextArea, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { TabPanel, Tabs } from '@kit/tabs';
import { TAG_COLORS } from '@kit/tokens';
import { t } from '@shell';
import type { CalendarInfo } from './context';
import { changeCalendar } from './data';
import { alertDrafts, alertsRecord } from './draft';
import type { AlertDraft } from './draft';
import { cssColor } from './model/colors';
import type { CalendarRights } from './model/types';
import { ReminderPicker } from './pickers/ReminderPicker';
import { findPrincipals, missing, NotAvailable, principalsByIds } from './server';
import type { PrincipalRow } from './server';

export type ShareLevel = 'freebusy' | 'read' | 'write' | 'manager';

export const LEVEL_RIGHTS: Readonly<Record<ShareLevel, CalendarRights>> = {
  freebusy: { mayReadFreeBusy: true, mayReadItems: false, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayShare: false, mayDelete: false, maySetMetadata: false },
  read: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: false, mayWriteOwn: false, mayUpdatePrivate: false, mayRSVP: false, mayShare: false, mayDelete: false, maySetMetadata: false },
  write: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true, mayShare: false, mayDelete: false, maySetMetadata: false },
  manager: { mayReadFreeBusy: true, mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true, mayShare: true, mayDelete: true, maySetMetadata: true },
};

export function levelOf(rights: CalendarRights | null | undefined): ShareLevel {
  if (rights?.mayShare || rights?.maySetMetadata) return 'manager';
  if (rights?.mayWriteAll || rights?.mayWriteOwn) return 'write';
  if (rights?.mayReadItems) return 'read';
  return 'freebusy';
}

export interface CalendarDialogProps {
  /** null creates a calendar in `account`. */
  readonly info: CalendarInfo | null;
  readonly account: string;
  readonly onClose: () => void;
}

type Availability = 'all' | 'attending' | 'none';

export function CalendarDialog({ info, account, onClose }: Readonly<CalendarDialogProps>) {
  const calendar = info?.calendar ?? null;
  const [tab, setTab] = useState('general');
  const [name, setName] = useState(calendar?.name ?? '');
  const [description, setDescription] = useState(calendar?.description ?? '');
  const [color, setColor] = useState<TagColor>(info?.tone ?? 'blue');
  const [availability, setAvailability] = useState<Availability>(calendar?.includeInAvailability ?? 'all');
  const [timed, setTimed] = useState<AlertDraft[]>(() => alertDrafts(calendar?.defaultAlertsWithTime));
  const [allDay, setAllDay] = useState<AlertDraft[]>(() => alertDrafts(calendar?.defaultAlertsWithoutTime));
  // Who it's shared with follows the calendar (its latest copy may arrive after the dialog opens) until it's edited.
  const sharedNow: Record<string, ShareLevel> = Object.fromEntries(Object.entries(calendar?.shareWith ?? {}).map(([id, rights]) => [id, levelOf(rights)]));
  const [editedShares, setShares] = useState<Record<string, ShareLevel> | null>(null);
  const shares = editedShares ?? sharedNow;
  const [error, setError] = useState<string | null>(null);
  const canShare = info === null || calendar?.myRights?.mayShare !== false;

  async function save() {
    if (!name.trim()) {
      setError(t('calendar.calendarDialog.nameNeeded'));
      throw new Error('name');
    }
    const fields: Record<string, unknown> = {
      name: name.trim(),
      description: description.trim() || null,
      color: cssColor(color),
      includeInAvailability: availability,
      defaultAlertsWithTime: alertsRecord(timed) ?? {},
      defaultAlertsWithoutTime: alertsRecord(allDay) ?? {},
    };
    if (!calendar) {
      const handle = changeCalendar(account, { create: { ...fields, isVisible: true, isSubscribed: true, ...(Object.keys(shares).length ? { shareWith: rightsOf(shares) } : {}) } }, t('calendar.change.createCalendar'));
      await handle.queued;
      onClose();
      return;
    }
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (JSON.stringify((calendar as Record<string, unknown>)[key] ?? null) !== JSON.stringify(value ?? null)) patch[key] = value;
    }
    for (const id of new Set([...Object.keys(sharedNow), ...Object.keys(shares)])) {
      if (sharedNow[id] === shares[id]) continue;
      patch[`shareWith/${id}`] = shares[id] ? LEVEL_RIGHTS[shares[id]] : null;
    }
    if (Object.keys(patch).length) {
      const handle = changeCalendar(account, { update: { id: calendar.id, patch } }, t('calendar.change.calendarSettings'));
      await handle.queued;
    }
    onClose();
  }

  const availabilityOptions: ChoiceOption<Availability>[] = [
    { value: 'all', label: t('calendar.calendarDialog.availabilityAll') },
    { value: 'attending', label: t('calendar.calendarDialog.availabilityAttending') },
    { value: 'none', label: t('calendar.calendarDialog.availabilityNone') },
  ];

  return (
    <Dialog
      open
      onClose={onClose}
      title={calendar ? t('calendar.calendarDialog.editTitle', { name: calendar.name ?? '' }) : t('calendar.calendarDialog.newTitle')}
      size="md"
      variant="sheet"
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('calendar.cancel')}
          </Button>
          <Button variant="primary" icon="check" onClick={save} onError={() => undefined}>
            {calendar ? t('calendar.editor.save') : t('calendar.calendarDialog.create')}
          </Button>
        </>
      }
    >
      <Tabs
        idBase="cal-dialog"
        label={t('calendar.calendarDialog.sections')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'general', label: t('calendar.calendarDialog.general') },
          { id: 'reminders', label: t('calendar.calendarDialog.reminders') },
          ...(canShare ? [{ id: 'sharing', label: t('calendar.calendarDialog.sharing'), badge: Object.keys(shares).length || undefined }] : []),
        ]}
      />
      <TabPanel idBase="cal-dialog" id="general" active={tab === 'general'} class="flex flex-col gap-3 pt-3">
        {error ? (
          <p class="text-fg-error text-sm" role="alert">
            {error}
          </p>
        ) : null}
        <TextField label={t('calendar.calendarDialog.name')} value={name} onValue={setName} required autoFocus />
        <fieldset class="flex flex-col gap-1">
          <legend class="kit-field-label">{t('calendar.calendarDialog.color')}</legend>
          <div class="flex flex-wrap gap-1">
            {TAG_COLORS.map((tone) => (
              <Chip key={tone} size="sm" color={tone} label={t(`calendar.color.${tone}`)} selected={tone === color} onClick={() => setColor(tone)} />
            ))}
          </div>
        </fieldset>
        <TextArea label={t('calendar.calendarDialog.description')} value={description} onValue={setDescription} rows={2} />
        <Select<Availability> label={t('calendar.calendarDialog.availability')} hint={t('calendar.calendarDialog.availabilityHint')} options={availabilityOptions} value={availability} onChange={setAvailability} />
      </TabPanel>
      <TabPanel idBase="cal-dialog" id="reminders" active={tab === 'reminders'} class="flex flex-col gap-4 pt-3">
        <section class="flex flex-col gap-2">
          <h3 class="kit-field-label">{t('calendar.calendarDialog.timedReminders')}</h3>
          <ReminderPicker alerts={timed} useDefaults={false} defaults={[]} allDay={false} noDefaults onChange={(list) => setTimed(list)} />
        </section>
        <section class="flex flex-col gap-2">
          <h3 class="kit-field-label">{t('calendar.calendarDialog.allDayReminders')}</h3>
          <ReminderPicker alerts={allDay} useDefaults={false} defaults={[]} allDay noDefaults onChange={(list) => setAllDay(list)} />
        </section>
      </TabPanel>
      {canShare ? (
        <TabPanel idBase="cal-dialog" id="sharing" active={tab === 'sharing'} class="flex flex-col gap-3 pt-3">
          <Sharing shares={shares} onChange={setShares} />
        </TabPanel>
      ) : null}
    </Dialog>
  );
}

function rightsOf(shares: Readonly<Record<string, ShareLevel>>): Record<string, CalendarRights> {
  return Object.fromEntries(Object.entries(shares).map(([id, level]) => [id, LEVEL_RIGHTS[level]]));
}

function Sharing({ shares, onChange }: Readonly<{ shares: Readonly<Record<string, ShareLevel>>; onChange: (shares: Record<string, ShareLevel>) => void }>) {
  const [names, setNames] = useState<ReadonlyMap<string, PrincipalRow>>(new Map());
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<PrincipalRow[]>([]);
  const [searching, setSearching] = useState(false);
  const unavailable = missing.value.has('principals');
  const ids = Object.keys(shares);
  const idsKey = ids.join(',');
  useEffect(() => {
    const unknown = ids.filter((id) => !names.has(id));
    if (!unknown.length || unavailable) return;
    principalsByIds(unknown)
      .then((rows) => setNames((now) => new Map([...now, ...rows.map((row) => [row.id, row] as const)])))
      .catch(() => undefined);
  }, [idsKey, unavailable]);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2 || unavailable) {
      setFound([]);
      return undefined;
    }
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      findPrincipals(q, controller.signal)
        .then((rows) => setFound(rows.filter((row) => !(row.id in shares))))
        .catch((error: unknown) => {
          if (!(error instanceof NotAvailable)) setFound([]);
        })
        .finally(() => setSearching(false));
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, unavailable, idsKey]);
  const levels: ChoiceOption<ShareLevel | 'remove'>[] = useMemo(
    () => [
      { value: 'freebusy', label: t('calendar.share.freebusy') },
      { value: 'read', label: t('calendar.share.read') },
      { value: 'write', label: t('calendar.share.write') },
      { value: 'manager', label: t('calendar.share.manager') },
    ],
    [],
  );
  const label = (id: string) => {
    const row = names.get(id);
    return row?.name || row?.address || row?.username || id;
  };
  return (
    <div class="flex flex-col gap-3">
      <p class="text-fg-muted text-sm">{t('calendar.share.intro')}</p>
      {unavailable ? (
        <p class="text-fg-warning text-sm" role="status">
          {t('calendar.share.lookupMissing')}
        </p>
      ) : (
        <div class="flex flex-col gap-1">
          <SearchField label={t('calendar.share.add')} placeholder={t('calendar.share.addPlaceholder')} value={query} onValue={setQuery} hideLabel={false} />
          {searching ? <p class="text-fg-muted text-sm">{t('calendar.share.searching')}</p> : null}
          {found.length ? (
            <ul class="flex flex-col gap-1" aria-label={t('calendar.share.results')}>
              {found.slice(0, 6).map((row) => (
                <li key={row.id}>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="user-plus"
                    onClick={() => {
                      setNames((now) => new Map(now).set(row.id, row));
                      onChange({ ...shares, [row.id]: 'read' });
                      setQuery('');
                    }}
                  >
                    {row.name || row.username} {row.address ? <span class="text-fg-muted">· {row.address}</span> : null}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
      {ids.length ? (
        <ul class="flex flex-col gap-2" aria-label={t('calendar.share.people')}>
          {ids.map((id) => (
            <li key={id} class="flex items-end gap-2">
              <span class="min-w-0 flex-1 truncate pb-2">{label(id)}</span>
              <Select<ShareLevel | 'remove'>
                label={t('calendar.share.levelFor', { name: label(id) })}
                hideLabel
                size="sm"
                options={levels}
                value={shares[id] ?? 'read'}
                onChange={(level) => onChange({ ...shares, [id]: level as ShareLevel })}
              />
              <IconButton
                icon="x"
                size="sm"
                variant="ghost"
                label={t('calendar.share.remove', { name: label(id) })}
                onClick={() => {
                  const next = { ...shares };
                  delete next[id];
                  onChange(next);
                }}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p class="text-fg-muted text-sm">{t('calendar.share.none')}</p>
      )}
    </div>
  );
}
