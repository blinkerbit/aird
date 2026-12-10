import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function BookingScreen(_props: Readonly<RouteProps>) {
  return (
    <section class="booking-screen p-4">
      <h1 class="text-xl font-semibold">{t('booking.title')}</h1>
    </section>
  );
}
