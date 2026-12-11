// Bookings guests made: upcoming, past and cancelled, beside the open one.
import { useEffect } from 'preact/hooks';
import type { BookingHostView } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Panes } from '@kit/layout';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { formatInstant } from '@lib/time';
import { navigate, t } from '@shell';
import type { BookingFilter } from './api';
import { BookingDetail } from './BookingDetail';
import { STATE_LABEL, STATE_TONE } from './format';
import { DetailLoading, DetailMissing, RowLink } from './parts';
import { bookingUrl, FILTERS } from './routes';
import { bookingById, bookings, isCalledOff, linkErrors, loadBookings, openBooking, requestCount } from './store';

const FILTER_LABEL = {
  upcoming: 'booking.bookings.upcoming',
  past: 'booking.bookings.past',
  cancelled: 'booking.bookings.cancelled',
} as const;

const NONE_LABEL = {
  upcoming: 'booking.bookings.noneUpcoming',
  past: 'booking.bookings.nonePast',
  cancelled: 'booking.bookings.noneCancelled',
} as const;

/** The bookings a list shows, in the order it shows them. */
export function shownBookings(list: readonly BookingHostView[], filter: BookingFilter, now = Date.now()): BookingHostView[] {
  const ended = (item: BookingHostView) => Date.parse(item.end) <= now;
  switch (filter) {
    case 'past':
      return list.filter((item) => !isCalledOff(item) && ended(item)).sort((a, b) => b.start.localeCompare(a.start));
    case 'cancelled':
      return list.filter(isCalledOff).sort((a, b) => b.start.localeCompare(a.start));
    default:
      return list.filter((item) => !isCalledOff(item) && !ended(item)).sort((a, b) => a.start.localeCompare(b.start));
  }
}

function BookingRows({ filter, selected }: Readonly<{ filter: BookingFilter; selected: string | null }>) {
  const view = bookings.value[filter];
  const list = shownBookings(view.list, filter);
  if (view.state === 'error' && !view.list.length) return <ErrorState title={t('booking.bookings.loadFailed')} onRetry={() => loadBookings(filter, true)} />;
  if (view.state !== 'ready' && !view.list.length) {
    return (
      <div class="p-3" aria-busy="true">
        <span class="sr-only">{t('booking.loading')}</span>
        <Skeleton lines={5} />
      </div>
    );
  }
  if (!list.length) return <EmptyState icon="calendar-days" title={t(NONE_LABEL[filter])} body={filter === 'upcoming' ? t('booking.bookings.noneBody') : undefined} />;
  return (
    <ul class="booking-list" aria-label={t(FILTER_LABEL[filter])}>
      {list.map((item) => {
        const start = Date.parse(item.start);
        return (
          <li key={item.id}>
            <RowLink href={bookingUrl({ booking: item.id, filter })} current={item.id === selected}>
              <span class="booking-date" aria-hidden="true">
                <span class="booking-date-month">{formatInstant(start, { month: 'short' })}</span>
                <span class="booking-date-day">{formatInstant(start, { day: 'numeric' })}</span>
              </span>
              <span class="booking-row-main">
                <span class="booking-row-title">{item.guest.name}</span>
                <span class="booking-row-sub">
                  {formatInstant(start, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })} · {item.title}
                </span>
              </span>
              {item.state === 'confirmed' ? null : (
                <span class={`booking-chip ${STATE_TONE[item.state]}`}>
                  {item.state === 'requested' ? <Icon name="clock" size={14} /> : null}
                  {t(STATE_LABEL[item.state])}
                </span>
              )}
            </RowLink>
          </li>
        );
      })}
    </ul>
  );
}

/** How many requests wait for the owner, beside the list's title. */
function RequestsWaiting() {
  const count = requestCount();
  if (!count) return null;
  return (
    <span class="booking-chip kit-tone-indigo" role="status">
      <Icon name="clock" size={14} />
      {count === 1 ? t('booking.bookings.oneRequest') : t('booking.bookings.requests', { count })}
    </span>
  );
}

export function BookingsPane({ bookingId, filter, online }: Readonly<{ bookingId: string | null; filter: BookingFilter; online: boolean }>) {
  const booking = bookingById(bookingId);
  const linkError = bookingId ? linkErrors.value.get(bookingId) : undefined;
  // Opened by link (a notification): fetch it when no list has it.
  useEffect(() => {
    if (bookingId && !booking && linkError === undefined) void openBooking(bookingId);
  }, [bookingId, !!booking]);

  const back = bookingUrl({ view: 'bookings', filter });
  let detail = null;
  if (bookingId) {
    if (booking) detail = <BookingDetail key={booking.id} booking={booking} back={back} online={online} />;
    else if (linkError !== undefined && (isEngineError(linkError, 'not_found') || isEngineError(linkError, 'forbidden'))) {
      detail = <DetailMissing message={t('booking.bookings.missing')} back={back} />;
    } else if (linkError !== undefined) {
      detail = <ErrorState title={t('booking.bookings.openFailed')} onRetry={() => openBooking(bookingId)} />;
    } else detail = <DetailLoading />;
  }

  return (
    <Panes
      class="booking-panes"
      list={
        <div class="booking-list-pane">
          <div class="booking-list-head">
            <h2 class="booking-list-title">{t('booking.bookings.title')}</h2>
            <RequestsWaiting />
          </div>
          <Tabs
            idBase="booking-filter"
            label={t('booking.bookings.show')}
            variant="pill"
            size="sm"
            class="booking-filter"
            items={FILTERS.map((id) => ({ id, label: t(FILTER_LABEL[id]) }))}
            value={filter}
            onChange={(id) => navigate(bookingUrl({ view: 'bookings', filter: id as BookingFilter }), { replace: true })}
          />
          {FILTERS.map((id) => (
            <TabPanel key={id} idBase="booking-filter" id={id} active={id === filter}>
              <BookingRows filter={id} selected={bookingId} />
            </TabPanel>
          ))}
        </div>
      }
      detail={detail}
      empty={<EmptyState icon="users" title={t('booking.bookings.pick')} />}
    />
  );
}
