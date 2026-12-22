// Whether this person uses "Encrypt my stored mail" (on now, or keys from
// before), asked once per visit. Search and other small notes read it.
import { signal, type ReadonlySignal } from '@preact/signals';
import { getState } from './api';
import { e2eeFlag, settledLib } from './lib';
import { forgetMyKeys } from './mykey';

/** Profile → Mail sends this after turning the switch on or off (apps/profile/pages/mail-e2ee/setup.ts). */
export const CHANGED_EVENT = 'aird-mail-e2ee-changed';

export type MailSwitch = 'on' | 'used' | 'never';

const status = signal<MailSwitch | null>(null);
let asking: Promise<void> | null = null;

/** The switch, or null until known (and always null with the flag off). Starts asking on first use. */
export function mailSwitch(): ReadonlySignal<MailSwitch | null> {
  if (e2eeFlag() && !asking) {
    asking = (async () => {
      const lib = await settledLib();
      if (!lib) return;
      const state = await getState(lib);
      if (state.state === 'on') status.value = 'on';
      else status.value = state.keys.length ? 'used' : 'never';
    })().catch(() => {
      asking = null;
    });
  }
  return status;
}

/** After the switch changed on this page (Profile), or in tests. */
export function forgetMailSwitch(): void {
  status.value = null;
  asking = null;
}

if (typeof window !== 'undefined') {
  window.addEventListener(CHANGED_EVENT, () => {
    forgetMailSwitch();
    forgetMyKeys();
    mailSwitch();
  });
}
