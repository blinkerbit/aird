// "Copy my booking link", from anywhere (the command bar, while writing an
// email): the link to the person's first bookable page, ready to paste so the
// other side picks a time.
import type { ActionDef } from '@contracts/actions';
import type { BookingPage } from '@contracts/wire.generated';
import { t } from '@shell';
import { listPages } from './api';
import { absoluteUrl } from './format';

/** The page to share: the first one taking bookings with a public meeting type, else the first one on. */
export function shareablePage(pages: readonly BookingPage[]): BookingPage | null {
  const on = pages.filter((page) => page.active);
  return on.find((page) => page.types.some((type) => type.active && !type.secret)) ?? on[0] ?? null;
}

const actions: readonly ActionDef[] = [
  {
    id: 'booking.copyLink',
    label: 'booking.action.copyLink',
    icon: 'calendar-clock',
    group: 'booking',
    when: () => true,
    run: async () => {
      const { pages } = await listPages();
      const page = shareablePage(pages);
      if (!page) return { message: t('booking.action.noPage') };
      await navigator.clipboard.writeText(absoluteUrl(page.url));
      return { message: t('booking.action.copied', { title: page.title }) };
    },
  },
];

export default actions;
