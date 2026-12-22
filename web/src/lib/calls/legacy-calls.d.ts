// What lib/calls adds to the kept call engine's context (aird/static/js/chat-calls.js).
// Merges with the engine's declaration in lib/legacy/chat/legacy-modules.d.ts.
declare module '@legacy/chat-calls.js' {
  import type { CallE2EEHooks } from '@lib/calls/types';

  export interface LegacyCallsContext {
    /** End-to-end call media (docs/build-notes/e2ee-built-H.md); used only when a token answer carries `e2ee`. */
    callE2EE?: CallE2EEHooks;
  }
}
