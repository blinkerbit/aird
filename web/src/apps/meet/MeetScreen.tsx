import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function MeetScreen(_props: Readonly<RouteProps>) {
  return (
    <section class="meet-screen p-4">
      <h1 class="text-xl font-semibold">{t('meet.title')}</h1>
    </section>
  );
}
