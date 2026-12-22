// End-to-end encryption's own screens (docs/e2ee-plan.md §2–3): the setup
// guide (/keys/setup), approving this device (/keys/approve) and a new
// recovery kit (/keys/kit). No nav item: Profile → Security, the banner and
// the shell's prompt open them. Only for people with the 'e2ee' flag; on
// every page ./AlwaysOn starts the keys themselves (kit/e2ee/host).
import type { SectionManifest } from '@contracts/section';

const manifest: SectionManifest = {
  id: 'keys',
  title: 'keys.title',
  icon: 'lock',
  plugin: null,
  flag: 'e2ee',
  // The keys strings are a lazy catalog (lib/i18n LAZY): load them with the screen.
  routes: [{ path: '/keys/:page?', load: () => import('@lib/i18n').then(({ loadStrings }) => Promise.all([import('./KeysScreen'), loadStrings('keys')])).then(([screen]) => screen) }],
  alwaysOn: () => import('./AlwaysOn'),
};

export default manifest;
