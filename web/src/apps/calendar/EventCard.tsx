// The open event: when (and "your time" when its zone differs), where, a Join
// button, people and their answers, my answer with a note, and what can be
// done with it. Aird list items and meets link back to where they live.
import { useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { getEngine } from '@engine';
import { Avatar } from '@kit/avatar';
import { Button, IconButton } from '@kit/button';
import { Dialog, promptDialog } from '@kit/dialog';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import type { MenuEntry } from '@kit/menu';
import { Popover } from '@kit/popover';
import { RichText } from '@kit/rich-text';
import type { Anchor } from '@kit/popover';
import { toast } from '@kit/toast';
import { toneClass } from '@kit/tokens';
import { navigate, t } from '@shell';
import { canEdit, useCal } from './context';
import type { CalendarCtx, CalendarInfo } from './context';
import { failureText, updateEvent } from './data';
import { alertDrafts } from './draft';
import type { AlertDraft } from './draft';
import { spanText, zoneCity } from './format';
import type { AirdCopy } from './model/links';
import { isHtmlDescription, joinLink, linkify, mapLink, placeName } from './model/links';
import type { Occurrence } from './model/occurrences';
import { addressOf, answerCounts, guests, iOrganize, isOptional, myStatus, newGuest, organizerAddress, participantKey } from './model/people';
import { eventZone, isRecurring, rulesOf } from './model/recur';
import { describeRules } from './model/repeat';
import type { EventLink, Participant, ParticipationStatus } from './model/types';
import { answer, copyLink, copyTo, download, remove, report, saveBlob } from './ops';
import { StatusIcon } from './pickers/GuestField';
import { isEmail } from './pickers/people';
import { reminderText } from './pickers/ReminderPicker';

export interface EventCardProps {
  readonly occurrence: Occurrence;
  readonly anchor: Anchor | null;
  readonly onClose: () => void;
  readonly onEdit: (occurrence: Occurrence) => void;
  readonly onDuplicate: (occurrence: Occurrence) => void;
  readonly onPrint: (occurrence: Occurrence) => void;
}

const GUESTS_SHOWN = 6;

export function EventCard(props: Readonly<EventCardProps>) {
  const cal = useCal();
  const { occurrence, anchor, onClose } = props;
  const title = occurrence.event.title || t('calendar.untitled');
  if (cal.size === 'phone' || !anchor) {
    return (
      <Dialog open onClose={onClose} title={title} hideTitle size="md" variant="sheet" class="cal-card-dialog">
        <CardBody {...props} />
      </Dialog>
    );
  }
  return (
    <Popover anchor={anchor} open onClose={onClose} role="dialog" label={title} focus placement="right-start" class="cal-card-popover">
      <CardBody {...props} />
    </Popover>
  );
}

function Row({ icon, children, label }: Readonly<{ icon: string; children: ComponentChildren; label?: string }>) {
  return (
    <div class="cal-card-row">
      <Icon name={icon} size={16} label={label} />
      <div class="min-w-0 flex-1">{children}</div>
    </div>
  );
}

const calendarLabel = (info: CalendarInfo) => (info.shared ? `${info.name} · ${info.accountName}` : info.name);

function CardBody(props: Readonly<EventCardProps>) {
  const { occurrence } = props;
  const cal = useCal();
  const event = occurrence.event;
  const info = cal.calendars.get(`${occurrence.account}/${occurrence.calendarId}`);
  const status = myStatus(event, cal.mine);
  const canAnswer = status !== null && !occurrence.copy && (info?.mayRsvp ?? true);
  const title = event.title || t('calendar.untitled');
  const place = placeName(event);
  const join = joinLink(event);
  const description = event.description?.trim() ?? '';
  return (
    <article class={`cal-card ${toneClass(occurrence.tone)}`} data-status={occurrence.status} aria-label={title}>
      <CardHeader {...props} info={info} status={status} title={title} />
      {occurrence.status === 'cancelled' ? (
        <p class="cal-card-banner" data-tone="error">
          {t('calendar.card.cancelled')}
        </p>
      ) : null}
      {occurrence.pending ? <p class="cal-card-banner">{t('calendar.saving')}</p> : null}
      <WhenRow occurrence={occurrence} />
      {occurrence.copy ? <CopyRow copy={occurrence.copy} /> : null}
      {join ? (
        <div class="cal-card-row">
          <Icon name="video" size={16} />
          <a class="btn btn-primary btn-sm" href={join} target="_blank" rel="noopener noreferrer">
            {t('calendar.card.join')}
          </a>
        </div>
      ) : null}
      {place ? <PlaceRow place={place} /> : null}
      {info ? (
        <Row icon="calendar" label={t('calendar.editor.calendar')}>
          <p class="text-sm">{calendarLabel(info)}</p>
        </Row>
      ) : null}
      <GuestsRow occurrence={occurrence} />
      {description ? <DescriptionRow text={description} html={isHtmlDescription(event)} /> : null}
      <AttachmentsRow occurrence={occurrence} />
      <RemindersRow occurrence={occurrence} />
      {canAnswer ? <RsvpFooter occurrence={occurrence} status={status} /> : null}
    </article>
  );
}

/** The card's "more" menu. */
function cardMenu(occurrence: Occurrence, title: string, cal: CalendarCtx, props: Pick<EventCardProps, 'onDuplicate' | 'onPrint'>): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (!occurrence.copy) {
    const own = `${occurrence.account}/${occurrence.calendarId}`;
    const targets: MenuEntry[] = [...cal.calendars.values()]
      .filter((item) => (item.writeAll || item.writeOwn) && item.key !== own)
      .map((item) => ({ id: `copy-${item.key}`, label: calendarLabel(item), run: () => copyTo(occurrence, item.account, item.calendar.id) }));
    entries.push({ id: 'duplicate', label: t('calendar.card.duplicate'), icon: 'copy', run: () => props.onDuplicate(occurrence) });
    if (targets.length) entries.push({ id: 'copy-to', label: t('calendar.card.copyTo'), icon: 'calendar-plus', items: targets });
    if (iOrganize(occurrence.base, cal.mine) && occurrence.event.participants) {
      entries.push({ id: 'forward', label: t('calendar.card.forward'), icon: 'forward', run: () => forward(occurrence, cal.mine) });
    }
  }
  entries.push(
    { id: 'export', label: t('calendar.card.export'), icon: 'download', run: () => download([occurrence.base], title) },
    { id: 'link', label: t('calendar.card.copyLink'), icon: 'link', run: () => copyLink(occurrence) },
    { id: 'print', label: t('calendar.card.print'), icon: 'printer', run: () => props.onPrint(occurrence) },
  );
  return entries;
}

function CardHeader(props: Readonly<EventCardProps & { info: CalendarInfo | undefined; status: ParticipationStatus | null; title: string }>) {
  const { occurrence, status, onClose } = props;
  const cal = useCal();
  const editable = canEdit(occurrence, props.info, cal.mine);
  const deletable = !occurrence.copy && (editable || status !== null);
  const struck = occurrence.status === 'cancelled' || status === 'declined';
  return (
    <header class="cal-card-head">
      <span class="cal-card-swatch" aria-hidden="true" />
      <h2 class="cal-card-title" data-struck={struck ? '' : undefined}>
        {props.title}
      </h2>
      <div class="flex shrink-0 items-center gap-1">
        {editable ? <IconButton icon="pencil" size="sm" variant="ghost" label={t('calendar.card.edit')} shortcut="E" onClick={() => props.onEdit(occurrence)} /> : null}
        {deletable ? (
          <IconButton
            icon="trash"
            size="sm"
            variant="ghost"
            label={t('calendar.card.delete')}
            onClick={async () => {
              await remove(occurrence, cal.mine);
              onClose();
            }}
          />
        ) : null}
        <MenuButton entries={cardMenu(occurrence, props.title, cal, props)} label={t('calendar.card.more')} size="sm" variant="ghost" />
        <IconButton icon="x" size="sm" variant="ghost" label={t('calendar.close')} onClick={onClose} />
      </div>
    </header>
  );
}

/** When, in my zone; in the event's own zone when that differs; and how it repeats. */
function WhenRow({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const cal = useCal();
  const event = occurrence.event;
  const zone = eventZone(event, cal.zone);
  const mine = spanText(occurrence, cal.zone, cal.locale);
  // The event's own time, when it reads differently (not for another name of the same zone).
  const theirs = !occurrence.allDay && event.timeZone ? spanText(occurrence, zone, cal.locale) : mine;
  return (
    <Row icon="clock">
      <p>{mine}</p>
      {theirs === mine ? null : <p class="text-fg-muted text-sm">{t('calendar.card.eventTime', { time: theirs, zone: zoneCity(zone) })}</p>}
      {isRecurring(occurrence.base) ? (
        <p class="text-fg-muted flex items-center gap-1 text-sm">
          <Icon name="repeat" size={14} />
          {describeRules(rulesOf(occurrence.base), occurrence.base.start)}
        </p>
      ) : null}
    </Row>
  );
}

/** A list item or meet shown in the calendar: a link to where it lives, never a second copy. */
function CopyRow({ copy }: Readonly<{ copy: AirdCopy }>) {
  const meet = copy.kind === 'meet';
  return (
    <Row icon={meet ? 'video' : 'list-checks'}>
      <p class="text-sm">{meet ? t('calendar.card.fromMeet') : t('calendar.card.fromLists')}</p>
      <a
        class="link text-sm"
        href={copy.url}
        onClick={(event) => {
          event.preventDefault();
          navigate(copy.url);
        }}
      >
        {meet ? t('calendar.card.openMeet') : t('calendar.card.openLists')}
      </a>
    </Row>
  );
}

function PlaceRow({ place }: Readonly<{ place: string }>) {
  const map = mapLink(place);
  return (
    <Row icon="map-pin" label={t('calendar.editor.location')}>
      <p class="break-words">{place}</p>
      {map ? (
        <a class="link text-sm" href={map} target="_blank" rel="noopener noreferrer">
          {t('calendar.card.map')}
        </a>
      ) : null}
    </Row>
  );
}

function GuestLine({ person, organizer }: Readonly<{ person: Participant; organizer: string | null }>) {
  const address = addressOf(person) ?? '';
  return (
    <li class="flex items-center gap-2">
      <Avatar person={{ name: person.name || undefined, email: address }} size={24} />
      <span class="min-w-0 flex-1 truncate text-sm">
        {person.name || address}
        {address === organizer ? <span class="text-fg-muted"> · {t('calendar.guests.organizer')}</span> : null}
        {isOptional(person) ? <span class="text-fg-muted"> · {t('calendar.guests.optional')}</span> : null}
      </span>
      <StatusIcon status={person.participationStatus ?? 'needs-action'} />
    </li>
  );
}

/** Who's invited and how they answered (the first few, then "more"). */
function GuestsRow({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const [all, setAll] = useState(false);
  const event = occurrence.event;
  const people = guests(event);
  if (!people.length) return null;
  const counts = answerCounts(event);
  const organizer = organizerAddress(event);
  const listed = all ? people : people.slice(0, GUESTS_SHOWN);
  return (
    <Row icon="users" label={t('calendar.editor.people')}>
      <p class="text-sm">{t('calendar.guests.counts', { yes: counts.accepted, no: counts.declined, maybe: counts.tentative, waiting: counts.waiting })}</p>
      <ul class="cal-card-guests">
        {listed.map((person) => (
          <GuestLine key={addressOf(person) ?? ''} person={person} organizer={organizer} />
        ))}
      </ul>
      {people.length > GUESTS_SHOWN ? (
        <button type="button" class="cal-link-btn text-sm" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('calendar.less') : t('calendar.moreCount', { n: people.length - GUESTS_SHOWN })}
        </button>
      ) : null}
    </Row>
  );
}

/** The description row: HTML ones (from Outlook and Google invites) through the kit's RichText. */
export function DescriptionRow({ text, html }: Readonly<{ text: string; html: boolean }>) {
  if (html) {
    return (
      <Row icon="file-text" label={t('calendar.editor.description')}>
        <RichText html={text} class="cal-card-description cal-rich" />
      </Row>
    );
  }
  return (
    <Row icon="file-text" label={t('calendar.editor.description')}>
      <p class="cal-card-description">
        {linkify(text).map((part, index) =>
          part.href ? (
            <a key={index} class="link" href={part.href} target="_blank" rel="noopener noreferrer">
              {part.text}
            </a>
          ) : (
            <span key={index}>{part.text}</span>
          ),
        )}
      </p>
    </Row>
  );
}

/** Saves an attachment the server keeps. */
async function downloadAttachment(account: string, blobId: string, link: EventLink): Promise<void> {
  const name = link.title ?? 'file';
  try {
    const blob = await getEngine().download(account, blobId, name, link.contentType ?? 'application/octet-stream');
    saveBlob(blob, name);
  } catch (failure) {
    toast({ message: failureText(failure), tone: 'error' });
  }
}

function AttachmentLink({ account, link }: Readonly<{ account: string; link: EventLink }>) {
  const blobId = link.blobId;
  if (blobId) {
    return (
      <button type="button" class="cal-link-btn text-sm" onClick={() => void downloadAttachment(account, blobId, link)}>
        {link.title || t('calendar.editor.attachment')}
      </button>
    );
  }
  return (
    <a class="link text-sm" href={link.href} target="_blank" rel="noopener noreferrer">
      {link.title || link.href}
    </a>
  );
}

function AttachmentsRow({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const attachments = Object.entries(occurrence.event.links ?? {}).filter(([, link]) => link.rel === 'enclosure' || link.blobId);
  if (!attachments.length) return null;
  return (
    <Row icon="paperclip" label={t('calendar.editor.attachments')}>
      <ul class="flex flex-col gap-1">
        {attachments.map(([id, link]) => (
          <li key={id}>
            <AttachmentLink account={occurrence.account} link={link} />
          </li>
        ))}
      </ul>
    </Row>
  );
}

function reminderLabel(alert: AlertDraft, allDay: boolean): string {
  const text = reminderText(alert.minutes, allDay);
  return alert.action === 'email' ? `${text} (${t('calendar.reminder.email')})` : text;
}

function RemindersRow({ occurrence }: Readonly<{ occurrence: Occurrence }>) {
  const alerts = alertDrafts(occurrence.event.alerts);
  if (!alerts.length) return null;
  return (
    <Row icon="bell" label={t('calendar.editor.reminders')}>
      <p class="text-sm">{alerts.map((alert) => reminderLabel(alert, occurrence.allDay)).join(', ')}</p>
    </Row>
  );
}

/** The note to send with an answer: undefined leaves the old one, null clears it. */
function noteValue(note: string | null): string | null | undefined {
  if (note === null) return undefined;
  return note.trim() || null;
}

/** My answer (yes, maybe, no) with an optional note. */
function RsvpFooter({ occurrence, status }: Readonly<{ occurrence: Occurrence; status: ParticipationStatus | null }>) {
  const cal = useCal();
  const [note, setNote] = useState<string | null>(null);
  const respond = async (next: ParticipationStatus) => {
    await answer(occurrence, next, cal.mine, noteValue(note));
    setNote(null);
  };
  const choice = (value: ParticipationStatus, icon: string, label: string) => (
    <Button size="sm" variant={status === value ? 'primary' : 'secondary'} icon={icon} aria-pressed={status === value} onClick={() => respond(value)}>
      {label}
    </Button>
  );
  return (
    <footer class="cal-card-rsvp" aria-label={t('calendar.rsvp.label')}>
      <p class="text-sm font-medium">{t('calendar.rsvp.question')}</p>
      <div class="flex flex-wrap items-center gap-1" role="group" aria-label={t('calendar.rsvp.label')}>
        {choice('accepted', 'check', t('calendar.rsvp.yes'))}
        {choice('tentative', 'circle-help', t('calendar.rsvp.maybe'))}
        {choice('declined', 'x', t('calendar.rsvp.no'))}
        {note === null ? (
          <Button size="sm" variant="ghost" icon="pencil" onClick={() => setNote('')}>
            {t('calendar.rsvp.addNote')}
          </Button>
        ) : null}
      </div>
      {note === null ? null : <TextField label={t('calendar.rsvp.note')} size="sm" value={note} onValue={setNote} placeholder={t('calendar.rsvp.notePlaceholder')} autoFocus />}
    </footer>
  );
}

/** Invite one more person to a meeting I organise. */
async function forward(occurrence: Occurrence, mine: ReadonlySet<string>): Promise<void> {
  if (!iOrganize(occurrence.base, mine)) return;
  const address = await promptDialog({
    title: t('calendar.card.forwardTitle'),
    label: t('calendar.card.forwardLabel'),
    confirmLabel: t('calendar.card.forwardSend'),
    validate: (text) => (isEmail(text) ? null : t('calendar.card.forwardInvalid')),
  });
  if (!address) return;
  const clean = address.trim().toLowerCase();
  const people = occurrence.base.participants ?? {};
  if (Object.values(people).some((person) => addressOf(person) === clean)) {
    toast(t('calendar.card.forwardAlready'));
    return;
  }
  const key = participantKey(clean, new Set(Object.keys(people)));
  const handle = updateEvent(occurrence.account, occurrence.eventId, { [`participants/${key}`]: newGuest(clean, null) }, { notify: true, label: t('calendar.change.forward') });
  report([handle], t('calendar.card.forwarded', { address: clean }));
  await handle.queued;
}
