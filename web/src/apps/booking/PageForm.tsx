// A booking page's own settings: title, address, time zone, description,
// whether it takes bookings, email confirmation and the calendar bookings go
// to. Used to create a page (a dialog) and to change one (the Details tab).
import { useEffect, useId, useState } from 'preact/hooks';
import type { BookingPage } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { Check, Select, TextArea, TextField } from '@kit/field';
import { Dialog } from '@kit/dialog';
import { toast } from '@kit/toast';
import { t } from '@shell';
import * as api from './api';
import { calendars, loadCalendars } from './calendars';
import { SLUG_PATTERN } from './format';
import { putPage, refreshPage } from './store';
import { ZoneField } from './ZoneField';
import { deviceZone } from './zones';

export interface PageDraft {
  title: string;
  slug: string;
  description: string;
  timeZone: string;
  active: boolean;
  requireEmailConfirmation: boolean;
  /** '' is the default calendar. */
  calendarId: string;
}

type DraftErrors = Partial<Record<keyof PageDraft, string>>;

export function draftOf(page: BookingPage | null): PageDraft {
  return {
    title: page?.title ?? '',
    slug: page?.slug ?? '',
    description: page?.description ?? '',
    timeZone: page?.timeZone ?? deviceZone(),
    active: page?.active ?? true,
    requireEmailConfirmation: page?.requireEmailConfirmation ?? false,
    calendarId: page?.calendarId ?? '',
  };
}

/** What's wrong before sending (the server checks again). */
export function checkPage(draft: PageDraft, creating: boolean): DraftErrors {
  const errors: DraftErrors = {};
  if (!draft.title.trim()) errors.title = t('booking.error.required');
  else if (draft.title.trim().length > 200) errors.title = t('booking.error.tooLong', { max: 200 });
  const slug = draft.slug.trim();
  if (slug ? !SLUG_PATTERN.test(slug) : !creating) errors.slug = t('booking.error.slug');
  if (draft.description.length > 2000) errors.description = t('booking.error.tooLong', { max: 2000 });
  return errors;
}

function fieldMessage(field: string, problem: string): string {
  if (problem === 'required') return t('booking.error.required');
  if (field !== 'slug') return t('booking.error.invalid');
  return problem === 'reserved' ? t('booking.error.slugReserved') : t('booking.error.slug');
}

/** The server's refusal as a message on the field it is about; null when it isn't about one. */
export function pageProblem(error: unknown): DraftErrors | null {
  if (isEngineError(error, 'conflict') && error.message === 'slug_taken') return { slug: t('booking.error.slugTaken') };
  const field = api.fieldOf(error);
  if (!field) return null;
  const message = fieldMessage(field.field, field.problem);
  const key = ({ title: 'title', slug: 'slug', description: 'description', timeZone: 'timeZone', calendarId: 'calendarId' } as const)[field.field as 'title'];
  return key ? { [key]: message } : null;
}

/** Only what changed, as the server takes it. */
export function pageChanges(draft: PageDraft, page: BookingPage | null): api.PageInput {
  const next: api.PageInput = {
    title: draft.title.trim(),
    description: draft.description.trim(),
    timeZone: draft.timeZone,
    active: draft.active,
    requireEmailConfirmation: draft.requireEmailConfirmation,
    calendarId: draft.calendarId || null,
  };
  const slug = draft.slug.trim();
  if (slug) next.slug = slug;
  if (!page) return next;
  const changed: api.PageInput = {};
  for (const [key, value] of Object.entries(next) as [keyof api.PageInput, unknown][]) {
    if (value !== page[key as keyof BookingPage]) (changed as Record<string, unknown>)[key] = value;
  }
  return changed;
}

function PageFields({ draft, onDraft, errors, creating, disabled }: Readonly<{ draft: PageDraft; onDraft: (draft: PageDraft) => void; errors: DraftErrors; creating: boolean; disabled?: boolean }>) {
  useEffect(() => {
    void loadCalendars();
  }, []);
  const set = <K extends keyof PageDraft>(key: K, value: PageDraft[K]) => onDraft({ ...draft, [key]: value });
  const known = calendars.value ?? [];
  const options = [
    { value: '', label: t('booking.page.defaultCalendar') },
    ...known.map((calendar) => ({ value: calendar.id, label: calendar.name })),
    ...(draft.calendarId && calendars.value && !known.some((calendar) => calendar.id === draft.calendarId)
      ? [{ value: draft.calendarId, label: t('booking.page.otherCalendar') }]
      : []),
  ];
  return (
    <div class="booking-form">
      <TextField label={t('booking.page.title')} value={draft.title} onValue={(value) => set('title', value)} error={errors.title} required disabled={disabled} maxLength={200} />
      <TextField
        label={t('booking.page.slug')}
        value={draft.slug}
        onValue={(value) => set('slug', value.toLowerCase())}
        hint={creating && !draft.slug ? t('booking.page.slugEmpty') : t('booking.page.slugHint', { path: `/book/${draft.slug || '…'}` })}
        error={errors.slug}
        disabled={disabled}
        maxLength={48}
        autoCapitalize="none"
        spellcheck={false}
      />
      <ZoneField label={t('booking.page.timeZone')} value={draft.timeZone} onValue={(value) => set('timeZone', value)} hint={t('booking.page.timeZoneHint')} error={errors.timeZone} disabled={disabled} />
      <TextArea label={t('booking.page.description')} value={draft.description} onValue={(value) => set('description', value)} hint={t('booking.page.descriptionHint')} error={errors.description} disabled={disabled} rows={2} maxLength={2000} />
      <Select label={t('booking.page.calendar')} value={draft.calendarId} onChange={(value) => set('calendarId', value)} options={options} hint={t('booking.page.calendarHint')} error={errors.calendarId} />
      <Check variant="switch" label={t('booking.page.active')} description={t('booking.page.activeHint')} checked={draft.active} onChange={(value) => set('active', value)} disabled={disabled} />
      <Check
        variant="switch"
        label={t('booking.page.confirm')}
        description={t('booking.page.confirmHint')}
        checked={draft.requireEmailConfirmation}
        onChange={(value) => set('requireEmailConfirmation', value)}
        disabled={disabled}
      />
    </div>
  );
}

export function PageCreateDialog({ open, onClose, onCreated }: Readonly<{ open: boolean; onClose: () => void; onCreated: (page: BookingPage) => void }>) {
  const [draft, setDraft] = useState<PageDraft>(() => draftOf(null));
  const [errors, setErrors] = useState<DraftErrors>({});
  useEffect(() => {
    if (open) {
      setDraft(draftOf(null));
      setErrors({});
    }
  }, [open]);

  const create = async () => {
    const found = checkPage(draft, true);
    setErrors(found);
    if (Object.keys(found).length) throw new Error('invalid');
    try {
      const page = await api.createPage(pageChanges(draft, null));
      putPage(page);
      toast({ message: t('booking.page.created', { title: page.title }), tone: 'success' });
      onClose();
      onCreated(page);
    } catch (error) {
      const problem = pageProblem(error);
      if (problem) setErrors(problem);
      else toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      throw error;
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('booking.page.newTitle')}
      description={t('booking.page.newBody')}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('booking.cancel')}
          </Button>
          <Button variant="primary" icon="plus" onClick={create}>
            {t('booking.page.create')}
          </Button>
        </>
      }
    >
      <PageFields draft={draft} onDraft={setDraft} errors={errors} creating />
    </Dialog>
  );
}

/** The Details tab of an open page. */
export function PageDetails({ page, online }: Readonly<{ page: BookingPage; online: boolean }>) {
  const formId = useId();
  const [draft, setDraft] = useState<PageDraft>(() => draftOf(page));
  const [errors, setErrors] = useState<DraftErrors>({});
  const changes = pageChanges(draft, page);
  const dirty = Object.keys(changes).length > 0;
  // A newer page from the server: follow it unless there are edits here.
  useEffect(() => {
    if (!dirty) setDraft(draftOf(page));
  }, [page]);

  const save = async () => {
    const found = checkPage(draft, false);
    setErrors(found);
    if (Object.keys(found).length) throw new Error('invalid');
    try {
      putPage(await api.updatePage(page.id, { ...changes, version: page.version }));
      toast({ message: t('booking.saved'), tone: 'success' });
    } catch (error) {
      if (isEngineError(error, 'conflict') && error.message === 'version') {
        await refreshPage(page.id);
        toast({ message: t('booking.error.changedElsewhere'), tone: 'warning' });
      } else {
        const problem = pageProblem(error);
        if (problem) setErrors(problem);
        else toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      }
      throw error;
    }
  };

  return (
    <form
      id={formId}
      class="booking-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty && online) void save().catch(() => undefined);
      }}
    >
      <fieldset class="booking-fieldset" disabled={!online}>
        <legend class="sr-only">{t('booking.page.detailsTab')}</legend>
        <PageFields draft={draft} onDraft={setDraft} errors={errors} creating={false} disabled={!online} />
      </fieldset>
      <div class="booking-savebar">
        <Button
          variant="ghost"
          disabled={!dirty}
          onClick={() => {
            setDraft(draftOf(page));
            setErrors({});
          }}
        >
          {t('booking.discard')}
        </Button>
        <Button variant="primary" icon="check" disabled={!dirty || !online} onClick={save}>
          {t('booking.save')}
        </Button>
      </div>
    </form>
  );
}
