// Whether the transfers panel shows, and whether it is folded to a pill.
import { signal } from '@preact/signals';

export const transfersShown = signal(false);
export const transfersFolded = signal(false);

/** Show the panel unfolded (a transfer started, or the person asked). */
export function openTransfers(): void {
  transfersShown.value = true;
  transfersFolded.value = false;
}

export function closeTransfers(): void {
  transfersShown.value = false;
}
