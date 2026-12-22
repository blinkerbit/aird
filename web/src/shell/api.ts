// What sections may use from the shell ('@shell').
//
//   navigate('/mail/inbox')                      // inside the app, or a page load for old pages
//   openPanel({ key: 'chat', title, render })     // beside the screen; a sheet on phones
//   const [density, setDensity] = useSetting<'comfy' | 'compact'>('mail.density');
//   const who = useMe();                          // null until /api/me has loaded
//   setBadge('mail', 3);                          // the nav item's unread count
//   const url = workerUrl('mail-io');             // a section worker's URL, or null
//   registerNoticeRenderer('calendar.alert', show) // a notify kind shown your way, not as a toast
//   <Picker providers={[peopleSearch]} … />        // contacts and Aird users, one hit per address
//   await pickFiles({…}), await pickFolder({…})  // pick in Files from anywhere (files-pick.tsx)
//   const stop = registerBusy(() => uploading()) // hold automatic reloads while work runs (lib/busy.ts)
//   void signOut()                               // wipe this device's data, then POST /logout
//
// Shell parts with weight of their own are imported on their own, so only the
// sections that use them load them (as kit parts are):
//   '@shell/parts/settings'  SettingsFrame, SettingsGroup and the setting rows
//   '@shell/parts/tags'      useUserTags and UserTagField: a person's own tags
export { currentLanguage, t } from '@lib/i18n';
export { isBusy, registerBusy } from '@lib/busy';
export { siteOrigin } from '@lib/site';
export type { BusyCheck } from '@lib/busy';
export { closeCommandBar, openCommandBar } from './command-state';
export { registerNoticeRenderer } from './notices';
export type { NoticeRenderer } from './notices';
export { peopleSearch } from './people';
export { getSetting, setSetting, useSetting } from './settings';
export { signOut } from './sign-out';
export { pickFiles, pickFolder } from './files-pick';
export type { PickedFile, PickFilesOptions, PickFolderOptions } from './files-pick';
export { beginDrag, dragGesture, endDrag } from './drag';
export { chatRefText, listRefText, mailRefHref } from './drag-refs';
export type { DragPayload } from './drag';
export { closePanel, conversationsOnScreen, currentTile, navigate, openLink, openPanel, panel, sectionOpen, setBadge, useTile } from './state';
export type { PanelSpec } from './state';
export { setTheme, theme } from './theme';
import type { Me } from '@contracts/wire.generated';
import { boot, me } from './state';

/** Who is signed in, and what they may use; null until it has loaded. */
export function useMe(): Me | null {
  return me.value;
}

/**
 * Where this build serves a section worker (web/src/apps/<id>/workers/<name>.worker.ts),
 * or null when it has none by that name (tests, or a page from an older build):
 *
 *   const url = workerUrl('mail-io');
 *   const worker = url ? new Worker(url, { type: 'module', name: 'mail-io' }) : null;
 *
 * Without one, run the same job on the page. The worker's file lives under the
 * section's workers/ folder, and so does everything it imports from the section.
 */
export function workerUrl(name: string): string | null {
  return boot.value.workers.get(name) ?? null;
}
