import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function CalendarScreen(_props: Readonly<RouteProps>) {
  return (
    <section class="calendar-screen p-4">
      <h1 class="text-xl font-semibold">{t('calendar.title')}</h1>
    </section>
  );
}
