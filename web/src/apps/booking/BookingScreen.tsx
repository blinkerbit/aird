// Booking: the person's booking pages (meeting types, hours) and the bookings
// guests made. /booking?page=<id> opens a page; /booking?booking=<id> opens a
// booking (host notifications link there).
import { useEffect } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { useEngineStatus } from '@engine';
import { Icon } from '@kit/icons';
import { TabPanel, Tabs } from '@kit/tabs';
import { navigate, t } from '@shell';
import { BookingsPane } from './BookingsPane';
import { PagesPane } from './PagesPane';
import { bookingUrl, filterOf } from './routes';
import { loadBookings, loadPages } from './store';

const TABS_ID = 'booking-tabs';

export default function BookingScreen({ query }: Readonly<RouteProps>) {
  const online = useEngineStatus().online;
  const pageId = query.page ?? null;
  const bookingId = query.booking ?? null;
  const view = bookingId || query.view === 'bookings' ? 'bookings' : 'pages';
  const filter = filterOf(query.filter);

  useEffect(() => {
    void loadPages();
  }, []);
  useEffect(() => {
    if (view === 'bookings') void loadBookings(filter);
  }, [view, filter]);
  // Back online: show what changed meanwhile.
  useEffect(() => {
    if (!online) return;
    void loadPages(true);
    if (view === 'bookings') void loadBookings(filter, true);
  }, [online]);

  return (
    <section class="booking-screen" aria-labelledby="booking-title">
      <header class="booking-header">
        <h1 id="booking-title" class="booking-title">
          {t('booking.title')}
        </h1>
        <Tabs
          idBase={TABS_ID}
          label={t('booking.sections')}
          size="sm"
          items={[
            { id: 'pages', label: t('booking.tab.pages'), icon: 'calendar-clock' },
            { id: 'bookings', label: t('booking.tab.bookings'), icon: 'users' },
          ]}
          value={view}
          onChange={(id) => navigate(bookingUrl({ view: id === 'bookings' ? 'bookings' : 'pages', filter }))}
        />
      </header>
      {online ? null : (
        <p class="booking-offline" role="status">
          <Icon name="wifi-off" size={16} />
          <span>{t('booking.offline')}</span>
        </p>
      )}
      <TabPanel idBase={TABS_ID} id="pages" active={view === 'pages'} class="booking-panel">
        <PagesPane pageId={pageId} online={online} />
      </TabPanel>
      <TabPanel idBase={TABS_ID} id="bookings" active={view === 'bookings'} class="booking-panel">
        <BookingsPane bookingId={bookingId} filter={filter} online={online} />
      </TabPanel>
    </section>
  );
}
