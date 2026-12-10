// Travel and order cards above a verified sender's message: the booking at a
// glance, "Add to calendar" (or update the copy already there), and the
// sender's own manage or tracking link, checked before it opens. Loaded only
// when a message has schema.org details.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { t } from '@shell';
import { formatInstant } from '@lib/time';
import { addOrUpdate, calendarAccount, findEvent } from './calendar';
import { durationText } from './ics';
import { checkAndOpen } from './MessageBody';
import { cardUid, hasEvent, travelCards, type CardKind, type CardPlace, type CardTime, type TravelCard } from './schema';

const ICONS: Readonly<Record<CardKind, string>> = {
  flight: 'plane',
  train: 'train-front',
  bus: 'bus',
  hotel: 'bed-double',
  car: 'car',
  event: 'ticket',
  restaurant: 'utensils',
  parcel: 'package',
  order: 'shopping-bag',
};

const KINDS: Readonly<Record<CardKind, string>> = {
  flight: 'mail.card.flight',
  train: 'mail.card.train',
  bus: 'mail.card.bus',
  hotel: 'mail.card.hotel',
  car: 'mail.card.car',
  event: 'mail.card.event',
  restaurant: 'mail.card.restaurant',
  parcel: 'mail.card.parcel',
  order: 'mail.card.order',
};

const LINKS: Readonly<Record<CardKind, string>> = {
  flight: 'mail.card.manage',
  train: 'mail.card.manage',
  bus: 'mail.card.manage',
  hotel: 'mail.card.manage',
  car: 'mail.card.manage',
  event: 'mail.card.manage',
  restaurant: 'mail.card.manage',
  parcel: 'mail.card.track',
  order: 'mail.card.viewOrder',
};

const kindLabel = (kind: CardKind) => t(KINDS[kind] as `mail.${string}`);
const placeLabel = (place: CardPlace) => (place.code && place.code !== place.name ? `${place.name} (${place.code})` : place.name);
const placeText = (place: CardPlace | null) => (place ? placeLabel(place) : '');

function timeText(time: CardTime | null): string {
  if (!time) return '';
  if (time.allDay && time.at !== null) return formatInstant(time.at, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }, 'UTC');
  if (time.at !== null) return formatInstant(time.at, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  // No offset: the sender's local time, as written.
  return time.text.replace('T', ' ').replace(/:\d{2}(?:\.\d+)?$/, '');
}

/** "2026-12-10T09:30" without an offset, as wall time. */
function wallTime(text: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?/.exec(text);
  return match ? `${match[1]}T${match[2]}:${match[3] ?? '00'}` : null;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19);

/** How long the event runs when the card doesn't say: a table two hours, anything else one. */
const defaultMinutes = (kind: CardKind) => (kind === 'restaurant' ? 120 : 60);

/** Minutes between two times, or the default when they make no sense. */
function minutesOr(kind: CardKind, minutes: number | null): number {
  return minutes !== null && Number.isFinite(minutes) && minutes > 0 ? minutes : defaultMinutes(kind);
}

/** When the card's event is: whole days, a moment in time, or the sender's wall time as written. */
function eventTimes(card: TravelCard, start: CardTime): Record<string, unknown> {
  const endAt = card.end?.at ?? null;
  if (start.allDay && start.at !== null) {
    const nights = endAt === null ? 1 : Math.max(1, Math.round((endAt - start.at) / 86_400_000));
    return { start: `${start.text.slice(0, 10)}T00:00:00`, showWithoutTime: true, timeZone: null, duration: `P${nights}D` };
  }
  if (start.at !== null) {
    const minutes = minutesOr(card.kind, endAt === null ? null : Math.round((endAt - start.at) / 60_000));
    return { start: iso(start.at), timeZone: 'Etc/UTC', duration: durationText(minutes, false) };
  }
  const end = card.end ? wallTime(card.end.text) : null;
  const from = wallTime(start.text) ?? `${start.text.slice(0, 10)}T00:00:00`;
  const minutes = minutesOr(card.kind, end ? Math.round((Date.parse(`${end}Z`) - Date.parse(`${from}Z`)) / 60_000) : null);
  return { start: from, timeZone: null, duration: durationText(minutes, false) };
}

/** The card as a JSCalendar event: its own times, the journey or venue as the place. */
export function cardEvent(card: TravelCard): Record<string, unknown> & { uid: string } {
  const start = card.start as CardTime;
  const route = card.from && card.to ? `${placeText(card.from)} → ${placeText(card.to)}` : '';
  const title = [`${kindLabel(card.kind)} ${card.title}`.trim(), route].filter(Boolean).join(' · ');
  const event: Record<string, unknown> & { uid: string } = { '@type': 'Event', uid: cardUid(card), title, ...eventTimes(card, start) };
  const where = card.place ?? card.from?.name;
  if (where) event.locations = { l1: { '@type': 'Location', name: where } };
  const notes = [card.provider, card.reference ? t('mail.card.reference', { reference: card.reference }) : null, card.detail].filter(Boolean);
  if (notes.length) event.description = notes.join('\n');
  return event;
}

function CalendarButton({ card }: Readonly<{ card: TravelCard }>) {
  const [state, setState] = useState<'unknown' | 'missing' | 'there'>('unknown');
  const account = calendarAccount();
  useEffect(() => {
    if (!account) return undefined;
    let live = true;
    findEvent(account, cardUid(card)).then(
      (found) => live && setState(found ? 'there' : 'missing'),
      () => live && setState('missing'),
    );
    return () => {
      live = false;
    };
  }, [account, cardUid(card)]);
  if (!account || state === 'unknown') return null;
  return (
    <Button
      size="sm"
      variant={state === 'there' ? 'soft' : 'primary'}
      icon={state === 'there' ? 'refresh-cw' : 'calendar-plus'}
      onClick={async () => {
        await addOrUpdate(cardEvent(card), card.title || kindLabel(card.kind));
        setState('there');
      }}
    >
      {state === 'there' ? t('mail.invite.update') : t('mail.invite.add')}
    </Button>
  );
}

function CardView({ card }: Readonly<{ card: TravelCard }>) {
  const when = [timeText(card.start), timeText(card.end)].filter(Boolean).join(' – ');
  const route = card.from || card.to ? `${placeText(card.from)} → ${placeText(card.to)}` : '';
  const link = card.url;
  return (
    <section class="mail-travel-card" data-kind={card.kind} aria-label={kindLabel(card.kind)}>
      <Icon name={ICONS[card.kind]} size={20} class="mail-travel-icon" />
      <div class="mail-travel-text">
        <p class="mail-travel-kind">{[kindLabel(card.kind), card.provider].filter(Boolean).join(' · ')}</p>
        {card.title ? <p class="mail-travel-title">{card.title}</p> : null}
        {route ? <p class="mail-travel-line">{route}</p> : null}
        {when ? (
          <p class="mail-travel-line">
            <Icon name="clock" size={14} /> {card.kind === 'parcel' ? t('mail.card.expected', { when }) : when}
          </p>
        ) : null}
        {card.place ? (
          <p class="mail-travel-line">
            <Icon name="map-pin" size={14} /> {card.place}
          </p>
        ) : null}
        {card.reference ? <p class="mail-travel-line text-fg-muted">{t('mail.card.reference', { reference: card.reference })}</p> : null}
        {card.detail ? <p class="mail-travel-line text-fg-muted">{card.detail}</p> : null}
      </div>
      <div class="mail-travel-actions">
        {hasEvent(card) ? <CalendarButton card={card} /> : null}
        {link ? (
          <Button size="sm" variant="ghost" icon="external-link" onClick={() => checkAndOpen(link, '')}>
            {t(LINKS[card.kind] as `mail.${string}`)}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/** The cards for a message (nothing when it has none). */
export function TravelCards({ html }: Readonly<{ html: string }>) {
  const cards = useMemo(() => travelCards(html), [html]);
  if (!cards.length) return null;
  return (
    <div class="mail-travel-cards">
      {cards.map((card) => (
        <CardView key={cardUid(card)} card={card} />
      ))}
    </div>
  );
}
