// The order of the ring strip and how each ring looks. The server already
// sends rings in this order; the page sorts again so a ring that just changed
// (seen, muted) moves at once.
import type { Ring } from '../source/wire';

export type RingLook = 'new' | 'seen';

/** 0 something unseen, 1 all seen, 2 muted (never coloured, always last). */
function group(ring: Ring): number {
  if (ring.muted) return 2;
  return ring.seenAll ? 1 : 0;
}

/** Your own ring first, then unseen, then seen, then muted; newest first in each. */
export function orderRings<T extends Ring>(rings: readonly T[]): T[] {
  return [...rings].sort((a, b) => {
    if (a.mine !== b.mine) return a.mine ? -1 : 1;
    const byGroup = group(a) - group(b);
    if (byGroup) return byGroup;
    if (a.latestAt !== b.latestAt) return b.latestAt - a.latestAt;
    return a.username.localeCompare(b.username, undefined, { sensitivity: 'base' });
  });
}

/** Coloured when there is something new and the person isn't muted; grey otherwise. */
export function ringLook(ring: Ring | null | undefined): RingLook | undefined {
  if (!ring || ring.count <= 0) return undefined;
  if (ring.mine) return 'seen';
  return !ring.seenAll && !ring.muted ? 'new' : 'seen';
}

/** Where the viewer starts in someone's blinks: the first one you haven't seen, else the first. */
export function startIndex(blinks: readonly { readonly seen: boolean }[]): number {
  const first = blinks.findIndex((blink) => !blink.seen);
  return first < 0 ? 0 : first;
}

/** People to watch after this one: the next rings with something unseen (muted ones never play on). */
export function playOn(rings: readonly Ring[], from: string): string[] {
  const ordered = orderRings(rings.filter((ring) => !ring.mine));
  const at = ordered.findIndex((ring) => ring.username === from);
  return ordered.slice(at + 1).filter((ring) => !ring.muted && !ring.seenAll).map((ring) => ring.username);
}
