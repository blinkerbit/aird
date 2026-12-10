// The booking section. Keep this file small: screens, actions and search load lazily.
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'booking',
  title: 'booking.title',
  icon: 'booking',
  plugin: 'booking',
  nav: { order: 45, path: '/booking' },
  routes: [{ path: '/booking', load: () => import('./BookingScreen') }],
};

export default manifest;
