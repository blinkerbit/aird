// lib/e2ee for chat, loaded on demand (never in a first load), and the chat
// space handles. Keeps ./state's keysState and statuses in step with the
// library so the screens can read them without loading crypto.
import { effect } from '@preact/signals';
import type * as Lib from '@lib/e2ee';
import { blockKeyExport } from '@lib/legacy/chat/e2e';
import { deleteOldStore, dropOldStore } from './old-store';
import { chatSpace, keysState, myName, noteStatus } from './state';

export type E2EELib = typeof Lib;
export type ChatSpace = ReturnType<E2EELib['space']>;

let loading: Promise<E2EELib> | null = null;
const followed = new Set<string>();

/** lib/e2ee, loaded once (a failed load is tried again next time). */
export function loadLib(): Promise<E2EELib> {
  loading ??= import('@lib/e2ee').then(
    (lib) => {
      let device = lib.e2ee.deviceId.peek();
      effect(() => {
        // Signed out here, or this device removed (its keys are cleared): the old chat engine's store goes too
        // (./old-store). Not when the server only says "disabled" for a while: this device's id stays then.
        const now = lib.e2ee.deviceId.value;
        if (device !== null && now === null) {
          const user = myName();
          void (user ? dropOldStore(user) : deleteOldStore());
        }
        device = now;
      });
      effect(() => {
        const state = lib.e2ee.state.value;
        keysState.value = state;
        // The recovery kit replaces the old key file (no export without a passphrase).
        blockKeyExport(state === 'on' || state === 'locked' || state === 'pending');
      });
      return lib;
    },
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/**
 * The space of a conversation, its status followed into ./state. Epoch 0 comes
 * from the source ./legacy registered with lib/e2ee (looked up when epoch 1
 * is made, so it reaches handles made before it too).
 */
export async function chatSpaceOf(conversationId: string): Promise<ChatSpace> {
  const lib = await loadLib();
  const handle = lib.space(chatSpace(conversationId));
  if (!followed.has(conversationId)) {
    followed.add(conversationId);
    effect(() => noteStatus(conversationId, handle.status.value));
  }
  return handle;
}

/** This device can use its keys now. */
export async function keysOn(): Promise<boolean> {
  const lib = await loadLib();
  return lib.e2ee.state.value === 'on';
}

/** Tests: load again (vi.mock or a new browser swaps the module). */
export function forgetLib(): void {
  loading = null;
  followed.clear();
}
