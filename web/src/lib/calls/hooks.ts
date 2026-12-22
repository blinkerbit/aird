// The call engine's way into end-to-end call media (lib/calls/e2ee.ts), for its
// context: initCalls({ callE2EE }). Tiny on purpose: the module behind it, and
// lib/e2ee behind that, load only when a call is end-to-end, or, for the downgrade
// check (expects), only while the e2ee flag is on.
import { e2eeFlags } from '../e2ee/config';
import type { CallE2EEHooks } from './types';

/**
 * The hooks, with the e2ee flag as the app knows it from /api/me at startup
 * (chat installs these: apps/chat/always/runtime.ts callsContext).
 */
export function callE2EEHooksFor(flagOn: () => boolean): CallE2EEHooks {
  return {
    canJoin: (space) => import('./e2ee').then((calls) => calls.canJoinCall(space)),
    open: (args) => import('./e2ee').then((calls) => calls.openCallE2EE(args)),
    // `options.flagOn`: the caller knows the flag itself (Meet reads /api/me).
    expects: (space, options) =>
      (options?.flagOn ?? flagOn()) ? import('./e2ee').then((calls) => calls.expectsE2EE(space, { flagOn: true })) : Promise.resolve(false),
  };
}

/**
 * The default the call bridge passes (lib/legacy/chat/calls.ts), until an app
 * installs its own: the flag as lib/e2ee was handed it, which is only once the
 * shell has configured it.
 */
export const callE2EEHooks: CallE2EEHooks = callE2EEHooksFor(() => e2eeFlags()?.['e2ee'] === true);
