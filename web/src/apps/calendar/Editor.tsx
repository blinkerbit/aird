// The full editor: every property of an event, for a new one or an existing
// one (or one occurrence of a repeat). People who were invited (not the
// organiser) change only their own copy: reminders, colour and busy/free.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RefPlace } from '@contracts/refs';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Dialog } from '@kit/dialog';
import { Check, Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { TAG_COLORS } from '@kit/tokens';
import { addDays, compareDates, daysBetween, minutesOf, timeFromMinutes, toInstant } from '@lib/time';
import type { PlainDate, PlainTime } from '@lib/time';
import { t, useMe } from '@shell';
import { choose } from './ask';
import type { Choice } from './ask';
import { useCal } from './context';
import type { CalendarCtx, CalendarInfo } from './context';
import { createEvent, destroyEvent, failureText } from './data';
import { addedGuests, alertDrafts, changedProps, draftProblem, draftSpan, localId, moveDraftTo, newEvent } from './draft';
import type { AlertDraft, AttachmentDraft, Draft } from './draft';
import { spanText } from './format';
import { copyOf, planEdit } from './model/edit';
import type { Scope } from './model/edit';
import { busyFromOccurrences } from './model/freebusy';
import type { BusyBlock } from './model/freebusy';
import type { Occurrence } from './model/occurrences';
import { iOrganize, organizerAddress } from './model/people';
import { isRecurring } from './model/recur';
import { DAY_MS, formatLocal } from './model/time';
import type { CalendarEvent } from './model/types';
import { askNotify, report, runPlan } from './ops';
import { FreeBusy, workHoursOf } from './pickers/FreeBusy';
import type { PersonBusy } from './pickers/FreeBusy';
import { GuestField } from './pickers/GuestField';
import { ReminderPicker } from './pickers/ReminderPicker';
import { RepeatPicker } from './pickers/RepeatPicker';
import { ZonePicker } from './pickers/ZonePicker';
import { syncMeetAfter } from './meet';
import { MeetLinkField } from './MeetLink';
import { DescriptionField, openedDraft, useDescriptionRefs } from './refs/editor';
import type { SavedEvent } from './refs/editor';
import { fetchBusy } from './server';

export interface EditorRequest {
  readonly draft: Draft;
  /** The occurrence being changed; null for a new event. */
  readonly occurrence: Occurrence | null;
}

export interface EditorProps {
  readonly request: EditorRequest;
  readonly onClose: () => void;
  /** Stalwart's calendar settings (working hours). */
  readonly settings: unknown;
}

type SetDraft = (patch: Partial<Draft>) => void;

function defaultsOf(info: CalendarInfo | undefined, allDay: boolean): AlertDraft[] {
  return alertDrafts(allDay ? info?.calendar.defaultAlertsWithoutTime : info?.calendar.defaultAlertsWithTime);
}

/** Who organises: the event's organiser, or me once I invite someone. */
function organizerOf(original: CalendarEvent | null, guests: number, myAddress: string | null): string | null {
  if (original) return organizerAddress(original);
  return guests && myAddress ? myAddress.toLowerCase() : null;
}

function editorTitle(isNew: boolean, locked: boolean): string {
  if (isNew) return t('calendar.editor.newTitle');
  return locked ? t('calendar.editor.myCopyTitle') : t('calendar.editor.editTitle');
}

/** Calendars I can put events in. */
function calendarChoices(calendars: ReadonlyMap<string, CalendarInfo>): ChoiceOption<string>[] {
  return [...calendars.values()]
    .filter((item) => item.writeAll || item.writeOwn)
    .map((item) => ({ value: item.key, label: item.shared ? `${item.name} · ${item.accountName}` : item.name }));
}

/** Other events at the same time (to warn about). */
function overlapsOf(cal: CalendarCtx, occurrence: Occurrence | null, span: { start: number; end: number }): Occurrence[] {
  const clashes = (item: Occurrence) => !item.free && !item.allDay && item.status !== 'cancelled' && item.myStatus !== 'declined' && item.start < span.end && item.end > span.start;
  return cal.occurrences.filter((item) => item.key !== occurrence?.key && item.eventId !== occurrence?.eventId && clashes(item));
}

/** Me (with my busy times from the calendar) and the guests (theirs come from the server). */
type GuestBusy = ReadonlyMap<string, readonly BusyBlock[] | null>;

function peopleOf(cal: CalendarCtx, occurrence: Occurrence | null, draft: Draft, myAddress: string | null, guestBusy: GuestBusy): PersonBusy[] {
  const list: PersonBusy[] = [{ address: myAddress ?? 'me', name: t('calendar.fb.you'), busy: busyFromOccurrences(cal.occurrences, occurrence?.key) }];
  const me = myAddress?.toLowerCase();
  for (const guest of draft.guests) if (guest.address !== me) list.push({ address: guest.address, name: guest.name, busy: guestBusy.get(guest.address) ?? null });
  return list;
}

/**
 * Busy times are asked for by the week the event is in: from a day before it
 * to three weeks on, which covers the grid's days and the suggestions'
 * fortnight, so moving the event within the week asks nothing new.
 */
const WEEK_MS = 7 * DAY_MS;
const BUSY_BEFORE_MS = DAY_MS;
const BUSY_AFTER_MS = 3 * WEEK_MS;
/** Asked a moment after the guests or the week change: the server answers 30 asks a minute. */
const BUSY_WAIT_MS = 400;

/**
 * Guests' busy times from Aird's calendar server while the grid is open (busy
 * blocks only; people it can't read stay unknown, and so does everyone while
 * the server lacks the part).
 */
function useGuestBusy(addresses: readonly string[], around: number, open: boolean): GuestBusy {
  const [found, setFound] = useState<GuestBusy>(new Map());
  const key = addresses.join(',');
  const week = Math.floor(around / WEEK_MS) * WEEK_MS;
  useEffect(() => {
    if (!open || !addresses.length) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchBusy(addresses, week - BUSY_BEFORE_MS, week + BUSY_AFTER_MS, controller.signal).then(
        (busy) => setFound(busy),
        () => setFound(new Map()),
      );
    }, BUSY_WAIT_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, week, open]);
  return found;
}

// ---- saving -----------------------------------------------------------------------

interface SaveContext {
  readonly draft: Draft;
  readonly info: CalendarInfo;
  readonly zone: string;
  readonly mine: ReadonlySet<string>;
  readonly me: { readonly address: string; readonly name: string } | null;
  /** The uid for a new event (references in its description name it). */
  readonly uid?: string;
  /** Told what the engine took, once it did (references follow the event). */
  readonly onSaved?: (saved: SavedEvent) => void;
}

async function saveNew(c: SaveContext): Promise<void> {
  const notify = c.draft.guests.length > 0;
  const event = newEvent(c.draft, { displayZone: c.zone, me: c.me, uid: c.uid });
  const handle = createEvent(c.info.account, event, { notify });
  report([handle], notify ? t('calendar.savedInvited') : t('calendar.saved'));
  c.onSaved?.({ handles: [handle], account: c.info.account, eventId: null });
  // An Aird Meet link: the meeting now belongs to this event.
  syncMeetAfter([handle], c.draft.link, typeof event.uid === 'string' ? event.uid : null);
  await handle.queued;
}

/** Which occurrences a change to a repeat covers (null when the person cancelled). */
async function changeScope(occurrence: Occurrence, changes: Readonly<Record<string, unknown>>): Promise<Scope | null> {
  if (!isRecurring(occurrence.base) || !occurrence.recurrenceId) return 'all';
  const choices: Choice<Scope>[] = [
    { value: 'following', label: t('calendar.scope.following'), icon: 'calendar-days' },
    { value: 'all', label: t('calendar.scope.all'), icon: 'calendar-clock' },
  ];
  // A new repeat or another calendar can't apply to one occurrence alone.
  const newRepeat = 'recurrenceRule' in changes || 'recurrenceRules' in changes;
  if (!newRepeat && !('calendarIds' in changes)) choices.unshift({ value: 'this', label: t('calendar.scope.this'), icon: 'calendar' });
  return choose<Scope>(t('calendar.scope.editTitle'), choices);
}

async function saveChanges(c: SaveContext, occurrence: Occurrence): Promise<void> {
  const changes = changedProps(c.draft, occurrence.event, { displayZone: c.zone, me: c.me });
  if (!Object.keys(changes).length) return;
  // Moving to a calendar in another account: a copy there, then removed here.
  if (c.info.account !== occurrence.account) {
    const copy = { ...copyOf(occurrence.base), ...changes };
    const moved = [createEvent(c.info.account, copy, { notify: false }), destroyEvent(occurrence.account, occurrence.eventId, { notify: false })];
    report(moved, t('calendar.moved'));
    syncMeetAfter(moved, c.draft.link, typeof copy.uid === 'string' ? copy.uid : null);
    c.onSaved?.({ handles: moved, account: c.info.account, eventId: null });
    return;
  }
  const scope = await changeScope(occurrence, changes);
  if (!scope) throw new Error('cancelled');
  const notify = await askNotify(occurrence, c.mine, 'edit');
  if (notify === null) throw new Error('cancelled');
  const handles = runPlan(occurrence.account, planEdit(occurrence.base, occurrence.recurrenceId, scope, changes), notify, t('calendar.change.update'));
  const invited = notify && addedGuests(c.draft, occurrence.event).length > 0;
  report(handles, invited ? t('calendar.savedInvited') : t('calendar.saved'));
  syncMeetAfter(handles, c.draft.link, occurrence.base.uid);
  c.onSaved?.({ handles, account: occurrence.account, eventId: occurrence.eventId });
  await Promise.all(handles.map((handle) => handle.queued));
}

interface SaveInput {
  readonly draft: Draft;
  readonly info: CalendarInfo | undefined;
  readonly occurrence: Occurrence | null;
  readonly zone: string;
  readonly mine: ReadonlySet<string>;
  readonly me: SaveContext['me'];
  readonly uid?: string;
  readonly onSaved?: (saved: SavedEvent) => void;
}

/** Saves the draft, or says what's wrong with it. */
async function saveDraft(input: SaveInput): Promise<ReturnType<typeof draftProblem>> {
  const { info } = input;
  if (!info) return 'calendar.editor.noCalendar';
  const problem = draftProblem(input.draft, input.zone);
  if (problem) return problem;
  const context: SaveContext = { draft: input.draft, info, zone: input.zone, mine: input.mine, me: input.me, uid: input.uid, onSaved: input.onSaved };
  await (input.occurrence ? saveChanges(context, input.occurrence) : saveNew(context));
  return null;
}

/** Me as the organiser of what I invite people to. */
function senderOf(address: string | null, name: string | undefined): SaveContext['me'] {
  return address ? { address: address.toLowerCase(), name: name ?? '' } : null;
}

/** Files to attach: uploaded to the event's account one by one. */
async function upload(files: readonly File[], account: string, onAdded: (item: AttachmentDraft) => void, onBusy: (delta: 1 | -1) => void): Promise<void> {
  for (const file of files) {
    onBusy(1);
    try {
      const result = await getEngine().upload(account, file);
      onAdded({ id: localId('f'), title: file.name, blobId: result.blobId, contentType: file.type || 'application/octet-stream', size: file.size });
    } catch (failure) {
      toast({ message: failureText(failure), tone: 'error' });
    } finally {
      onBusy(-1);
    }
  }
}

// ---- date and time changes ---------------------------------------------------------

/** A field's new value as a change to the draft (none when it was cleared). */
function changeOf<T>(value: T | null, patch: (value: T) => Partial<Draft>): Partial<Draft> {
  return value ? patch(value) : {};
}

/** A new start date keeps the length (and, for timed events, the time). */
function withStartDate(draft: Draft, date: PlainDate, displayZone: string): Partial<Draft> {
  if (draft.allDay) return { startDate: date, endDate: addDays(date, Math.max(0, daysBetween(draft.startDate, draft.endDate))) };
  return moveDraftTo(draft, toInstant(date, draft.startTime, draft.zone ?? displayZone), displayZone);
}

/** A new start time keeps the length (at least 15 minutes). */
function withStartTime(draft: Draft, time: PlainTime): Partial<Draft> {
  const length = minutesOf(draft.endTime) - minutesOf(draft.startTime) + compareDates(draft.endDate, draft.startDate) * 1440;
  const total = minutesOf(time) + Math.max(15, length);
  return { startTime: time, endTime: timeFromMinutes(total), endDate: addDays(draft.startDate, Math.floor(total / 1440)) };
}

// ---- the editor --------------------------------------------------------------------

export function Editor({ request, onClose, settings }: Readonly<EditorProps>) {
  const cal = useCal();
  const me = useMe();
  // References in the description come back as tokens (they are stored as text and links).
  const [opened] = useState(() => openedDraft(request.draft));
  const [draft, setDraft] = useState<Draft>(opened);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const occurrence = request.occurrence;
  const isNew = occurrence === null;
  const original = occurrence?.event ?? null;
  const myAddress = me?.mail.primary ?? null;
  const organizer = organizerOf(original, draft.guests.length, myAddress);
  const locked = original !== null && !iOrganize(original, cal.mine);
  const refs = useDescriptionRefs({ request, opened, draft, setDraft, mine: !locked });
  const dirty = JSON.stringify(draft) !== JSON.stringify(refs.baseline);
  const info = cal.calendars.get(draft.calendarKey);
  const [uploading, setUploading] = useState(0);

  const set: SetDraft = (patch) => {
    setError(null);
    setDraft((now) => ({ ...now, ...patch }));
  };

  async function save(): Promise<void> {
    const typed = draft;
    const problem = await saveDraft({
      draft: await refs.stored(typed),
      info,
      occurrence,
      zone: cal.zone,
      mine: cal.mine,
      me: senderOf(myAddress, me?.user.displayName),
      uid: refs.uid,
      onSaved: (saved) => refs.saved(saved, typed),
    });
    if (problem) {
      setError(t(problem));
      throw new Error(problem);
    }
    onClose();
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={editorTitle(isNew, locked)}
      size="lg"
      variant="sheet"
      dismissable={!dirty}
      initialFocus={locked ? undefined : '#cal-editor-title'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('calendar.cancel')}
          </Button>
          <Button variant="primary" icon="check" disabled={uploading > 0} onClick={save} onError={() => undefined}>
            {isNew && draft.guests.length ? t('calendar.editor.saveSend') : t('calendar.editor.save')}
          </Button>
        </>
      }
    >
      <form
        class="cal-editor flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save().catch(() => undefined);
        }}
      >
        {error ? (
          <p class="text-fg-error flex items-center gap-2 text-sm" role="alert">
            <Icon name="circle-alert" size={16} />
            {error}
          </p>
        ) : null}
        {locked ? (
          <LockedSummary occurrence={occurrence} organizer={organizer} />
        ) : (
          <MainFields draft={draft} set={set} occurrence={occurrence} info={info} organizer={organizer} myAddress={myAddress} settings={settings} refPlace={refs.place} />
        )}
        <section class="flex flex-col gap-2" aria-labelledby="cal-editor-reminders">
          <h3 id="cal-editor-reminders" class="kit-field-label">
            {t('calendar.editor.reminders')}
          </h3>
          <ReminderPicker
            alerts={draft.alerts}
            useDefaults={draft.useDefaultAlerts}
            defaults={defaultsOf(info, draft.allDay)}
            allDay={draft.allDay}
            onChange={(alerts, useDefaultAlerts) => set({ alerts, useDefaultAlerts })}
          />
        </section>
        {locked ? null : <Attachments draft={draft} setDraft={setDraft} account={info?.account ?? null} uploading={uploading} onBusy={(delta) => setUploading((n) => n + delta)} />}
        <div>
          <Button size="sm" variant="ghost" icon={more ? 'chevron-up' : 'chevron-down'} aria-expanded={more} onClick={() => setMore(!more)}>
            {t('calendar.editor.moreOptions')}
          </Button>
        </div>
        {more ? <MoreOptions draft={draft} set={set} locked={locked} /> : null}
        {/* Lets Enter in a field save; the footer's Save is the one people (and screen readers) use. */}
        <button type="submit" class="sr-only" tabIndex={-1} aria-hidden="true">
          {t('calendar.editor.save')}
        </button>
      </form>
    </Dialog>
  );
}

/** An invitation: what it is, and that only my own copy changes. */
function LockedSummary({ occurrence, organizer }: Readonly<{ occurrence: Occurrence | null; organizer: string | null }>) {
  const cal = useCal();
  return (
    <div class="cal-subpanel flex flex-col gap-1">
      <p class="font-semibold">{occurrence?.event.title || t('calendar.untitled')}</p>
      <p class="text-sm">{occurrence ? spanText(occurrence, cal.zone, cal.locale) : null}</p>
      <p class="text-fg-muted text-sm">{t('calendar.editor.lockedHint', { organizer: organizer ?? '' })}</p>
    </div>
  );
}

interface MainFieldsProps {
  readonly draft: Draft;
  readonly set: SetDraft;
  readonly occurrence: Occurrence | null;
  readonly info: CalendarInfo | undefined;
  readonly organizer: string | null;
  readonly myAddress: string | null;
  readonly settings: unknown;
  /** Where references typed in the description are seen (the event, its guests). */
  readonly refPlace: RefPlace | null;
}

/** What, when, where, which calendar, who, and notes. */
function MainFields(props: MainFieldsProps) {
  const { draft, set } = props;
  const cal = useCal();
  const span = draftSpan(draft, cal.zone);
  const overlaps = useMemo(() => (draft.free ? [] : overlapsOf(cal, props.occurrence, span)), [cal.occurrences, span.start, span.end, draft.free, props.occurrence]);
  const calendarOptions = calendarChoices(cal.calendars);
  const startLocal = formatLocal(draft.startDate, draft.allDay ? { hour: 0, minute: 0 } : draft.startTime);
  return (
    <>
      <TextField id="cal-editor-title" label={t('calendar.editor.title')} value={draft.title} onValue={(title) => set({ title })} placeholder={t('calendar.editor.titlePlaceholder')} />
      <WhenFields draft={draft} set={set} span={span} />
      {overlaps.length ? (
        <p class="text-fg-warning flex items-center gap-2 text-sm" role="status">
          <Icon name="warning" size={16} />
          {t('calendar.editor.overlaps', { titles: overlaps.slice(0, 3).map((item) => item.event.title || t('calendar.untitled')).join(', ') })}
        </p>
      ) : null}
      <RepeatPicker rules={draft.rules} start={draft.startDate} startLocal={startLocal} weekStart={cal.weekStart} onChange={(rules) => set({ rules })} />
      <Select<string> label={t('calendar.editor.calendar')} options={calendarOptions} value={draft.calendarKey} onChange={(calendarKey) => set({ calendarKey })} error={props.info ? null : t('calendar.editor.noCalendar')} />
      <div class="grid gap-3 sm:grid-cols-2">
        <TextField label={t('calendar.editor.location')} icon="map-pin" value={draft.location} onValue={(location) => set({ location })} />
        <MeetLinkField draft={draft} set={set} />
      </div>
      <PeopleSection draft={draft} set={set} occurrence={props.occurrence} organizer={props.organizer} myAddress={props.myAddress} span={span} settings={props.settings} />
      <DescriptionField value={draft.description} onValue={(description) => set({ description })} place={props.refPlace} />
    </>
  );
}

/** All day, time zone, start and end. */
function WhenFields({ draft, set, span }: Readonly<{ draft: Draft; set: SetDraft; span: { start: number; end: number } }>) {
  const cal = useCal();
  const sameDay = compareDates(draft.startDate, draft.endDate) === 0;
  const timed = !draft.allDay;
  const showYourTime = timed && draft.zone !== null && draft.zone !== cal.zone;
  return (
    <>
      <div class="flex flex-wrap items-center gap-3">
        {/* All-day events start out free; timed ones busy. */}
        <Check label={t('calendar.allDay')} checked={draft.allDay} onChange={(allDay) => set({ allDay, free: allDay })} />
        {timed ? <ZonePicker label={t('calendar.editor.zone')} value={draft.zone} allowFloating onChange={(zone) => set({ zone })} /> : null}
      </div>
      <div class="cal-editor-times">
        <DateField label={t('calendar.editor.starts')} value={draft.startDate} onValue={(date) => set(changeOf(date, (day) => withStartDate(draft, day, cal.zone)))} required />
        {timed ? <TimeField label={t('calendar.editor.startTime')} value={draft.startTime} onValue={(time) => set(changeOf(time, (at) => withStartTime(draft, at)))} step={15} /> : null}
        <span class="cal-editor-to" aria-hidden="true">
          –
        </span>
        <DateField label={t('calendar.editor.ends')} value={draft.endDate} min={draft.startDate} onValue={(date) => set(changeOf(date, (endDate) => ({ endDate })))} required />
        {timed ? (
          <TimeField label={t('calendar.editor.endTime')} value={draft.endTime} onValue={(time) => set(changeOf(time, (endTime) => ({ endTime })))} step={15} durationFrom={sameDay ? draft.startTime : null} />
        ) : null}
      </div>
      {showYourTime ? (
        <p class="text-fg-muted text-sm">{t('calendar.editor.yourTime', { time: spanText({ ...span, allDay: false }, cal.zone, cal.locale) })}</p>
      ) : null}
    </>
  );
}

interface PeopleProps {
  readonly draft: Draft;
  readonly set: SetDraft;
  readonly occurrence: Occurrence | null;
  readonly organizer: string | null;
  readonly myAddress: string | null;
  readonly span: { start: number; end: number };
  readonly settings: unknown;
}

/** Guests, and when everyone is free. */
function PeopleSection({ draft, set, occurrence, organizer, myAddress, span, settings }: PeopleProps) {
  const cal = useCal();
  const [findTime, setFindTime] = useState(false);
  const me = myAddress?.toLowerCase();
  const others = draft.guests.flatMap((guest) => (guest.address === me ? [] : [guest.address]));
  const guestBusy = useGuestBusy(others, span.start, findTime);
  const people = useMemo(() => peopleOf(cal, occurrence, draft, myAddress, guestBusy), [cal.occurrences, draft.guests, occurrence?.key, myAddress, guestBusy]);
  const invited = draft.guests.length > 0;
  return (
    <section class="flex flex-col gap-2" aria-label={t('calendar.editor.people')}>
      <GuestField
        guests={draft.guests}
        onChange={(guests) => set({ guests })}
        contactsAccount={cal.contactsAccount}
        organizer={invited ? organizer : null}
        editable
      />
      {invited ? (
        <div>
          <Button size="sm" variant="ghost" icon="calendar-clock" aria-expanded={findTime} onClick={() => setFindTime(!findTime)}>
            {t('calendar.fb.findTime')}
          </Button>
          {findTime ? (
            <FreeBusy
              people={people}
              start={span.start}
              end={span.end}
              zone={cal.zone}
              locale={cal.locale}
              hours={workHoursOf(settings, cal.workDays)}
              onPick={(start) => set(moveDraftTo(draft, start, cal.zone))}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

interface AttachmentsProps {
  readonly draft: Draft;
  readonly setDraft: (update: (now: Draft) => Draft) => void;
  readonly account: string | null;
  readonly uploading: number;
  readonly onBusy: (delta: 1 | -1) => void;
}

function Attachments({ draft, setDraft, account, uploading, onBusy }: AttachmentsProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const attach = (files: FileList | null) => {
    if (!files?.length || !account) return;
    void upload([...files], account, (item) => setDraft((now) => ({ ...now, attachments: [...now.attachments, item] })), onBusy);
  };
  return (
    <section class="flex flex-col gap-2" aria-labelledby="cal-editor-files">
      <h3 id="cal-editor-files" class="kit-field-label">
        {t('calendar.editor.attachments')}
      </h3>
      {draft.attachments.length ? (
        <ul class="flex flex-col gap-1">
          {draft.attachments.map((item) => (
            <li key={item.id} class="flex items-center gap-2">
              <Icon name="paperclip" size={16} />
              <span class="min-w-0 flex-1 truncate">{item.title || item.href}</span>
              <IconButton
                icon="x"
                size="sm"
                variant="ghost"
                label={t('calendar.editor.removeAttachment', { name: item.title })}
                onClick={() => setDraft((now) => ({ ...now, attachments: now.attachments.filter((other) => other.id !== item.id) }))}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div>
        <input ref={fileInput} type="file" multiple class="sr-only" tabIndex={-1} aria-hidden="true" onChange={(event) => attach(event.currentTarget.files)} />
        <Button size="sm" variant="ghost" icon="paperclip" busy={uploading > 0} onClick={() => fileInput.current?.click()}>
          {t('calendar.editor.attach')}
        </Button>
      </div>
    </section>
  );
}

/** Busy or free, colour, privacy, status and out of office. */
function MoreOptions({ draft, set, locked }: Readonly<{ draft: Draft; set: SetDraft; locked: boolean }>) {
  const colorOptions: ChoiceOption<string>[] = [{ value: '', label: t('calendar.editor.calendarColor') }, ...TAG_COLORS.map((color) => ({ value: color, label: t(`calendar.color.${color}`) }))];
  const outOfOffice = (on: boolean) => set({ outOfOffice: on, free: !on && draft.free, title: on && !draft.title ? t('calendar.outOfOffice') : draft.title });
  return (
    <div class="grid gap-3 sm:grid-cols-2">
      <Select<'busy' | 'free'>
        label={t('calendar.editor.showAs')}
        options={[
          { value: 'busy', label: t('calendar.editor.busy') },
          { value: 'free', label: t('calendar.editor.free') },
        ]}
        value={draft.free ? 'free' : 'busy'}
        onChange={(value) => set({ free: value === 'free' })}
      />
      <Select<string> label={t('calendar.editor.color')} options={colorOptions} value={draft.color ?? ''} onChange={(value) => set({ color: TAG_COLORS.find((color) => color === value) ?? null })} />
      {locked ? null : (
        <>
          <Select<Draft['privacy']>
            label={t('calendar.editor.privacy')}
            options={[
              { value: 'public', label: t('calendar.privacy.public') },
              { value: 'private', label: t('calendar.privacy.private') },
              { value: 'secret', label: t('calendar.privacy.secret') },
            ]}
            value={draft.privacy}
            onChange={(privacy) => set({ privacy })}
          />
          <Select<Draft['status']>
            label={t('calendar.editor.status')}
            options={[
              { value: 'confirmed', label: t('calendar.status.confirmed') },
              { value: 'tentative', label: t('calendar.status.tentative') },
              { value: 'cancelled', label: t('calendar.status.cancelled') },
            ]}
            value={draft.status}
            onChange={(status) => set({ status })}
          />
          <Check label={t('calendar.editor.outOfOffice')} description={t('calendar.editor.outOfOfficeHint')} checked={draft.outOfOffice} onChange={outOfOffice} />
        </>
      )}
    </div>
  );
}

