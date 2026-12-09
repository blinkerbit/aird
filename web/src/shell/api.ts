// What sections may use from the shell ('@shell').
//
//   navigate('/mail/inbox')                      // inside the app, or a page load for old pages
//   openPanel({ key: 'chat', title, render })     // beside the screen; a sheet on phones
//   const [density, setDensity] = useSetting<'comfy' | 'compact'>('mail.density');
//   const who = useMe();                          // null until /api/me has loaded
//   setBadge('mail', 3);                          // the nav item's unread count
export { currentLanguage, t } from '@lib/i18n';
export { closeCommandBar, openCommandBar } from './command-state';
export { getSetting, setSetting, useSetting } from './settings';
export { closePanel, navigate, openPanel, setBadge } from './state';
export type { PanelSpec } from './state';
export { setTheme, theme } from './theme';
import type { Me } from '@contracts/wire.generated';
import { me } from './state';

/** Who is signed in, and what they may use; null until it has loaded. */
export function useMe(): Me | null {
  return me.value;
}
