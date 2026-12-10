// The guest booking pages at /book/…: which view the server asked for.
import { t } from '@lib/i18n';
import type { GuestBoot } from './boot';
import { ConfirmView } from './ConfirmView';
import { ManageView } from './ManageView';
import { PageView } from './PageView';
import { Missing } from './parts';
import { TypeView } from './TypeView';

function View({ boot }: Readonly<{ boot: GuestBoot }>) {
  switch (boot.view) {
    case 'page':
      return <PageView page={boot.page} />;
    case 'type':
      return <TypeView page={boot.page} type={boot.type} />;
    case 'manage':
      return <ManageView token={boot.token} />;
    case 'confirm':
      return <ConfirmView token={boot.token} />;
    default:
      return <Missing />;
  }
}

export function GuestApp({ boot }: Readonly<{ boot: GuestBoot }>) {
  return (
    <main class="bk-guest">
      <View boot={boot} />
      <footer class="bk-footer">{t('public-booking.footer')}</footer>
    </main>
  );
}
