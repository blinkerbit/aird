// New and edit meeting: title, short name (//name in chat), who can open the
// link, the people invited when it is private, and the organiser's tags. A
// new meeting is for now, or scheduled: then it has a date, a start and an
// end, guests (Aird people or email addresses) and an invitation, and the
// server puts it in the organiser's calendar.
import { useId, useMemo, useRef, useState } from 'preact/hooks';
import type { SearchHit, SearchProvider } from '@contracts/search';
import type { IconName, MessageKey } from '@contracts/ui';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, RadioGroup, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Picker } from '@kit/picker';
import type { PlainDate, PlainTime } from '@lib/time';
import { addDays, deviceZone, minutesOf, timeFromMinutes, toInstant, todayIn, zonedParts } from '@lib/time';
import { t, useMe } from '@shell';
import { useUserTags } from '@shell/parts/tags';
import type { Meeting, MeetingDetail, MeetingDraft, Schedule, Visibility } from '../data/api';
import { isCalendarFailed, searchPeople } from '../data/api';
import { cleanSlug, formatWhen, suggestSlug } from '../data/format';
import { saveEdit, saveNew } from '../data/save';
import { useKeysOn } from './e2ee';
import { errorReason } from './errors';

export function personHit(username: string, name = ''): SearchHit {
  return { ref: { kind: 'person', id: username }, title: name || username, icon: 'user', ...(name && name !== username ? { subtitle: username } : {}) };
}

const BAD_EMAIL_CHAR = /[\s<>"]/;

/** One @, something before it, and a dot inside the domain; no spaces, quotes or brackets. */
export function isEmail(text: string): boolean {
  const value = text.trim();
  const at = value.indexOf('@');
  if (at < 1 || at !== value.lastIndexOf('@') || BAD_EMAIL_CHAR.test(value)) return false;
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

/** A guest typed as an email address. */
function emailHit(text: string): SearchHit | null {
  const address = text.trim().toLowerCase();
  return isEmail(address) ? { ref: { kind: 'person', id: address }, title: address, icon: 'mail' } : null;
}

function peopleProvider(me: string): SearchProvider {
  return {
    id: 'meet.people',
    section: 'meet',
    label: 'meet.dialog.people',
    search: async (_query, text, { limit, signal }) => {
      const found = await searchPeople(text.trim(), signal);
      return found
        .filter((person) => person.username !== me)
        .slice(0, limit)
        .map((person) => personHit(person.username, person.name));
    },
  };
}

/** The short name a new meeting gets from its title until the person types one. */
function autoSlug(title: string): string {
  return title.trim() ? suggestSlug(title) : '';
}

export type When = 'now' | 'schedule';

/** A scheduled meeting's time as the form holds it: one day, the end on the next when it is at or before the start. */
export interface Slot {
  readonly date: PlainDate;
  readonly start: PlainTime;
  readonly end: PlainTime;
}

const HALF_HOUR = 30;
const DAY_MINUTES = 1440;

/** The next half hour from `now` in `zone`, 30 minutes long. */
export function defaultSlot(now: number = Date.now(), zone: string = deviceZone()): Slot {
  const parts = zonedParts(now, zone);
  const next = (Math.floor(minutesOf(parts.time) / HALF_HOUR) + 1) * HALF_HOUR;
  const date = next >= DAY_MINUTES ? addDays(parts.date, 1) : parts.date;
  return { date, start: timeFromMinutes(next), end: timeFromMinutes(next + HALF_HOUR) };
}

/** Whether the end falls on the day after the start. */
function endsNextDay(slot: Slot): boolean {
  return minutesOf(slot.end) <= minutesOf(slot.start);
}

/** The slot as instants in `zone`. */
export function slotSpan(slot: Slot, zone: string): { start: number; end: number } {
  return {
    start: toInstant(slot.date, slot.start, zone),
    end: toInstant(endsNextDay(slot) ? addDays(slot.date, 1) : slot.date, slot.end, zone),
  };
}

/** A new start keeps the length. */
function movedStart(slot: Slot, start: PlainTime): Slot {
  const length = (minutesOf(slot.end) - minutesOf(slot.start) + DAY_MINUTES) % DAY_MINUTES || HALF_HOUR;
  return { ...slot, start, end: timeFromMinutes(minutesOf(start) + length) };
}

interface Form {
  readonly title: string;
  readonly slug: string;
  readonly visibility: Visibility;
  readonly people: readonly SearchHit[];
  readonly tagIds: readonly number[] | undefined;
}

/** Aird usernames among the people (email addresses can't open a private link). */
function usernames(people: readonly SearchHit[]): string[] {
  return people.map((hit) => hit.ref.id).filter((id) => !isEmail(id));
}

function newDraft(form: Form): MeetingDraft {
  const slug = cleanSlug(form.slug);
  return {
    title: form.title,
    visibility: form.visibility,
    participants: form.visibility === 'private' ? usernames(form.people) : [],
    ...(slug ? { slug } : {}),
    ...(form.tagIds ? { tagIds: form.tagIds } : {}),
  };
}

/** Changes for an existing meeting. The short name goes only when it changed: sending it again keeps the link, a new one moves it. */
function patchFor(existing: MeetingDetail, form: Form): Partial<MeetingDraft> {
  const draft = newDraft({ ...form, slug: '' });
  const wanted = cleanSlug(form.slug);
  return wanted === existing.slug ? draft : { ...draft, slug: wanted };
}

interface Plan {
  readonly existing: MeetingDetail | null;
  readonly form: Form;
  /** For a new scheduled meeting. */
  readonly schedule: Schedule | null;
}

/** What the toast says once it is made. */
function madeMessage(meeting: Meeting, schedule: Schedule | null): string {
  const title = meeting.title || t('meet.untitled');
  if (!schedule) return t('meet.createdToast', { title });
  const invited = schedule.notify && schedule.guests.length > 0;
  return t(invited ? 'meet.scheduledInvitedToast' : 'meet.scheduledToast', { title, when: formatWhen(schedule.start) });
}

/** Saves the plan (end to end where it can be, data/save.ts); resolves with the meeting and what to say about it. */
async function submit({ existing, form, schedule }: Plan, me: string): Promise<{ meeting: Meeting; message: string }> {
  if (existing) {
    const meeting = await saveEdit(existing, patchFor(existing, form));
    return { meeting, message: t('meet.savedToast') };
  }
  const meeting = await saveNew(newDraft(form), schedule, me);
  return { meeting, message: madeMessage(meeting, schedule) };
}

function failureText(failure: unknown, existing: MeetingDetail | null, when: When): string {
  if (existing) return t('meet.dialog.saveFailed', { reason: errorReason(failure) });
  if (when === 'now') return t('meet.dialog.createFailed', { reason: errorReason(failure) });
  return isCalendarFailed(failure) ? t('meet.dialog.calendarFailed') : t('meet.dialog.scheduleFailed', { reason: errorReason(failure) });
}

const NOTE: Readonly<Record<MeetingDetail['kind'], MessageKey>> = {
  now: 'meet.dialog.ttlNow',
  scheduled: 'meet.dialog.ttlEdit',
  booking: 'meet.dialog.ttlBooking',
};

/** The line under the form on how long the link works. */
function noteKey(existing: MeetingDetail | null, when: When): MessageKey {
  if (existing) return NOTE[existing.kind];
  return when === 'schedule' ? 'meet.dialog.ttlScheduled' : 'meet.dialog.ttlNow';
}

interface ScheduleFieldsProps {
  readonly slot: Slot;
  readonly onSlot: (slot: Slot) => void;
  readonly zone: string;
  readonly guests: readonly SearchHit[];
  readonly onGuests: (guests: readonly SearchHit[]) => void;
  readonly providers: readonly SearchProvider[];
  readonly notify: boolean;
  readonly onNotify: (notify: boolean) => void;
  /** The meeting will be end-to-end if everyone invited has turned encryption on. */
  readonly secret: boolean;
}

/** Date, start and end (in the browser's zone), guests and the invitation. */
function ScheduleFields({ slot, onSlot, zone, guests, onGuests, providers, notify, onNotify, secret }: Readonly<ScheduleFieldsProps>) {
  const nextDay = endsNextDay(slot);
  return (
    <fieldset class="meet-schedule-fields">
      <legend class="sr-only">{t('meet.dialog.scheduleLegend')}</legend>
      <div class="meet-times">
        <DateField
          label={t('meet.dialog.date')}
          value={slot.date}
          min={todayIn(zone)}
          required
          onValue={(date) => {
            if (date) onSlot({ ...slot, date });
          }}
        />
        <TimeField
          label={t('meet.dialog.start')}
          value={slot.start}
          step={15}
          required
          onValue={(start) => {
            if (start) onSlot(movedStart(slot, start));
          }}
        />
        <TimeField
          label={t('meet.dialog.end')}
          value={slot.end}
          step={15}
          required
          durationFrom={nextDay ? null : slot.start}
          onValue={(end) => {
            if (end) onSlot({ ...slot, end });
          }}
        />
      </div>
      <p class="meet-form-note">
        <Icon name="globe" size={16} />
        <span>
          {t('meet.dialog.zone', { zone })}
          {nextDay ? ` ${t('meet.dialog.endsNextDay')}` : ''}
        </span>
      </p>
      <Picker
        label={t('meet.dialog.guests')}
        hint={t('meet.dialog.guestsHint')}
        placeholder={t('meet.dialog.guestsPlaceholder')}
        providers={providers}
        multiple
        minChars={2}
        value={guests}
        onChange={onGuests}
        freeEntry={emailHit}
      />
      {secret && guests.some((hit) => isEmail(hit.ref.id)) ? (
        <p class="meet-form-note" data-meet-e2e-guests="">
          <Icon name="mail" size={16} />
          <span>{t('meet.e2e.guestsNote')}</span>
        </p>
      ) : null}
      <Check label={t('meet.dialog.notify')} description={t('meet.dialog.notifyHint')} checked={notify} onChange={onNotify} />
    </fieldset>
  );
}

export interface MeetDialogProps {
  readonly open: boolean;
  /** Null for a new meeting. */
  readonly existing: MeetingDetail | null;
  /** For a new meeting: what the When choice starts on. */
  readonly when?: When;
  readonly me: string;
  readonly onClose: () => void;
  /** `message` is what to tell the person about it. */
  readonly onSaved: (meeting: Meeting, message: string) => void;
}

/** The When choice and the scheduled meeting's fields. */
function useScheduleForm(initial: When) {
  const zone = useMemo(() => deviceZone(), []);
  const [when, setWhen] = useState<When>(initial);
  const [slot, setSlot] = useState<Slot>(() => defaultSlot(Date.now(), zone));
  const [notify, setNotify] = useState(true);
  return { zone, when, setWhen, slot, setSlot, notify, setNotify };
}

/** End-to-end (the flag on, this device holds keys): invite-only and not booked, or already sealed. */
function useSecret(existing: MeetingDetail | null, visibility: Visibility): boolean {
  const keys = useKeysOn();
  if (existing?.e2e) return true;
  return keys && visibility === 'private' && existing?.kind !== 'booking';
}

/** The short name to show: the typed one, none for a new end-to-end meeting (one made from the title would give it away), else one from the title. */
function shownSlugOf({ slugTyped, slug, title, blank }: { slugTyped: boolean; slug: string; title: string; blank: boolean }): string {
  if (slugTyped) return slug;
  return blank ? '' : autoSlug(title);
}

/** "Anyone signed in": not offered once the title is end-to-end. */
function publicOption(sealed: boolean) {
  const description = t(sealed ? 'meet.e2e.staysPrivate' : 'meet.dialog.publicHint');
  return { value: 'public' as const, label: t('meet.dialog.public'), description, ...(sealed ? { disabled: true } : {}) };
}

/** A managed account (its admin can recover it) isn't told "only their devices can read it". */
const titleNoteKey = (managed: boolean) => (managed ? 'meet.e2e.titleNoteManaged' : 'meet.e2e.titleNote');

/** Under the title: what end-to-end means for it (and for the calendar copy). */
function TitleNote({ secret, calendar }: Readonly<{ secret: boolean; calendar: boolean }>) {
  if (!secret) return null;
  return (
    <p class="meet-form-note" data-meet-e2e-title="">
      <Icon name="lock" size={16} />
      <span>{t(calendar ? 'meet.e2e.titleNoteCalendar' : titleNoteKey(useMe()?.flags['e2eeManaged'] === true))}</span>
    </p>
  );
}

export function MeetDialog({ open, existing, when: initialWhen = 'now', me, onClose, onSaved }: Readonly<MeetDialogProps>) {
  const formId = useId();
  const titleInput = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(existing?.title ?? '');
  const [slug, setSlug] = useState(existing?.slug ?? '');
  const [slugTyped, setSlugTyped] = useState(existing !== null);
  const [visibility, setVisibility] = useState<Visibility>(existing?.visibility ?? 'public');
  const [people, setPeople] = useState<readonly SearchHit[]>(() =>
    (existing?.participants ?? []).filter((name) => name !== existing?.organizer).map((name) => personHit(name)),
  );
  const tags = useUserTags(existing?.tagIds ?? []);
  const plan = useScheduleForm(initialWhen);
  const scheduling = !existing && plan.when === 'schedule';
  const [dirty, setDirty] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const peopleProviders = useMemo(() => [peopleProvider(me)], [me]);
  const secret = useSecret(existing, visibility);
  const shownSlug = shownSlugOf({ slugTyped, slug, title, blank: secret && !existing });
  const changed = <T,>(set: (value: T) => void) => (value: T) => {
    setDirty(true);
    set(value);
  };

  const scheduleOf = (): Schedule | null => {
    if (!scheduling) return null;
    const span = slotSpan(plan.slot, plan.zone);
    return { ...span, timeZone: plan.zone, guests: people.map((hit) => hit.ref.id), notify: plan.notify };
  };

  const save = async () => {
    const clean = title.trim();
    if (!clean) {
      setTitleError(t('meet.dialog.titleRequired'));
      titleInput.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const form: Form = { title: clean, slug: shownSlug, visibility, people, tagIds: tags.send ? await tags.ids() : undefined };
      const done = await submit({ existing, form, schedule: scheduleOf() }, me);
      onSaved(done.meeting, done.message);
    } catch (failure) {
      setError(failureText(failure, existing, plan.when));
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (saving) return;
    if (!dirty) {
      onClose();
      return;
    }
    void confirmDialog({
      title: t(existing ? 'meet.dialog.discardEdit' : 'meet.dialog.discardNew'),
      confirmLabel: t('meet.dialog.discard'),
      cancelLabel: t('meet.dialog.keepEditing'),
      danger: true,
    }).then((ok) => {
      if (ok) onClose();
    });
  };

  let submitAs: { label: MessageKey; icon: IconName } = { label: 'meet.dialog.create', icon: 'plus' };
  if (existing) submitAs = { label: 'meet.dialog.save', icon: 'check' };
  else if (scheduling) submitAs = { label: 'meet.dialog.schedule', icon: 'calendar-clock' };

  return (
    <Dialog
      open={open}
      onClose={close}
      title={t(existing ? 'meet.dialog.editTitle' : 'meet.dialog.newTitle')}
      variant="sheet"
      dismissable={!dirty && !saving}
      initialFocus="[data-meet-title]"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={saving}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" type="submit" form={formId} busy={saving} icon={submitAs.icon}>
            {t(submitAs.label)}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        class="meet-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving) void save();
        }}
      >
        <TextField
          ref={titleInput}
          data-meet-title=""
          label={t('meet.dialog.title')}
          required
          maxLength={200}
          placeholder={t('meet.dialog.titlePlaceholder')}
          value={title}
          error={titleError}
          onValue={changed((value: string) => {
            setTitle(value);
            if (value.trim()) setTitleError(null);
          })}
        />
        <TitleNote secret={secret} calendar={scheduling || existing?.kind === 'scheduled'} />
        {existing ? null : (
          <RadioGroup<When>
            label={t('meet.dialog.when')}
            value={plan.when}
            onChange={changed(plan.setWhen)}
            options={[
              { value: 'now', label: t('meet.dialog.now'), description: t('meet.dialog.nowHint') },
              { value: 'schedule', label: t('meet.dialog.scheduleChoice'), description: t('meet.dialog.scheduleHint') },
            ]}
          />
        )}
        {scheduling ? (
          <ScheduleFields
            slot={plan.slot}
            onSlot={changed(plan.setSlot)}
            zone={plan.zone}
            guests={people}
            onGuests={changed(setPeople)}
            providers={peopleProviders}
            notify={plan.notify}
            onNotify={changed(plan.setNotify)}
            secret={secret}
          />
        ) : null}
        <TextField
          label={t('meet.dialog.slug')}
          hint={t(secret ? 'meet.e2e.slugHint' : 'meet.dialog.slugHint')}
          placeholder={suggestSlug(t('meet.dialog.slugExample'))}
          autoComplete="off"
          spellcheck={false}
          maxLength={40}
          value={shownSlug}
          onValue={changed((value: string) => {
            setSlugTyped(true);
            setSlug(value);
          })}
          onBlur={() => {
            if (slugTyped) setSlug(cleanSlug(slug));
          }}
        />
        <RadioGroup<Visibility>
          label={t('meet.dialog.visibility')}
          value={visibility}
          onChange={changed(setVisibility)}
          options={[
            publicOption(existing?.e2e === true),
            { value: 'private', label: t('meet.dialog.private'), description: t(scheduling ? 'meet.dialog.privateGuestsHint' : 'meet.dialog.privateHint') },
          ]}
        />
        {visibility === 'private' && !scheduling ? (
          <Picker
            label={t('meet.dialog.people')}
            hint={t('meet.dialog.peopleHint')}
            placeholder={t('meet.dialog.peoplePlaceholder')}
            providers={peopleProviders}
            multiple
            minChars={2}
            value={people}
            onChange={changed(setPeople)}
          />
        ) : null}
        <Picker
          label={t('meet.dialog.tags')}
          hint={t('meet.dialog.tagsHint')}
          placeholder={t('meet.dialog.tagsPlaceholder')}
          providers={tags.providers}
          multiple
          minChars={0}
          value={tags.value}
          onChange={changed(tags.change)}
          freeEntry={tags.freeEntry}
          error={tags.failed ? t('meet.dialog.tagsFailed') : null}
        />
        <p class="meet-form-note">
          <Icon name="clock" size={16} />
          <span>{t(noteKey(existing, plan.when))}</span>
        </p>
        {error ? (
          <p class="meet-form-error" role="alert">
            <Icon name="circle-alert" size={16} />
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
