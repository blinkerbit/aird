import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'booking',
  title: 'booking.title',
  icon: 'calendar-clock',
  plugin: 'booking',
  nav: { order: 45, path: '/booking' },
  routes: [{ path: '/booking', load: () => import('./BookingScreen') }],
  actions: () => import('./actions').then((module) => module.default),
};

export default manifest;
