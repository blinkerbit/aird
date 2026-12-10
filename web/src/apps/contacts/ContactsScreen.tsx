import type { RouteProps } from '@contracts/section';
import { t } from '@shell';

export default function ContactsScreen(_props: Readonly<RouteProps>) {
  return (
    <section class="contacts-screen p-4">
      <h1 class="text-xl font-semibold">{t('contacts.title')}</h1>
    </section>
  );
}
