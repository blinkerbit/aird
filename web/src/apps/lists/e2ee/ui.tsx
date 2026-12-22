// What a list shows about end-to-end encryption (only with the e2ee flag):
// the badge beside its title ("End-to-end", "Not end-to-end yet: waiting for
// Ana"), "Public: not end-to-end" with one tap "Make private and encrypt" for
// its owner, and "This needs your keys" in place of the lines on a device
// that can't open them. An owner's private list that isn't end-to-end yet
// moves as soon as everyone on it is ready, when the owner opens it.
import type { ReadonlySignal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { E2EEBadge, LockedNotice } from '@kit/e2ee';
import { loadE2EE } from '@kit/e2ee/lib';
import { toast } from '@kit/toast';
import type { E2EEState, SpaceStatus } from '@lib/e2ee/types';
import { t } from '@shell';
import { e2eeFlag, keysOn, listSpace } from './sealed';

export interface SealedList {
  readonly id: string;
  readonly mine: boolean;
  readonly visibility: 'public' | 'private';
  readonly e2e?: boolean;
  readonly locked?: boolean;
  /** Its title or notes are sealed (openList sets it). */
  readonly sealed?: boolean;
  readonly title?: string;
  readonly notes?: string;
}

/** What the badge shows while a list's space is end-to-end but its own words are not moved yet. */
const MOVING: SpaceStatus = { e2e: false, ready: true, waiting: [], epoch: 0 };

/**
 * The list's space is end-to-end but its title or notes are still plain: any
 * member's device makes the space's first key once everyone is ready (the
 * grants worker), and only the owner's device moves what the list already
 * holds (lines first, then the title, see migrate.ts).
 */
export function stillPlain(list: SealedList): boolean {
  return list.e2e === true && list.sealed !== true && Boolean(list.title || list.notes);
}

/** The list's space status, once lib/e2ee has loaded (null until then, and with the flag off). */
function useSpaceStatus(listId: string, wanted: boolean): ReadonlySignal<SpaceStatus> | null {
  const [status, setStatus] = useState<ReadonlySignal<SpaceStatus> | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void loadE2EE()
      .then((lib) => {
        if (!live) return;
        const handle = lib.space(listSpace(listId));
        setStatus(handle.status);
        // Keys kept on this device open the lines without asking the server, so the
        // status (end-to-end or not) is only known once it is asked.
        void handle.refresh().catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [listId, wanted]);
  return status;
}

/** Make a public list private, then move it to end-to-end (now, when everyone on it is ready). */
export async function makePrivateAndEncrypt(list: SealedList, makePrivate: () => Promise<void>): Promise<void> {
  try {
    await makePrivate();
    const { moveList } = await import('./migrate');
    const moved = await moveList(list.id);
    toast({ message: moved ? t('lists.e2ee.makePrivate.done') : t('lists.e2ee.makePrivate.waiting'), tone: 'success' });
  } catch {
    toast({ message: t('lists.e2ee.makePrivate.failed'), tone: 'error' });
  }
}

export function ListBadge({ list, onMakePrivate }: Readonly<{ list: SealedList; onMakePrivate: () => Promise<void> }>) {
  const on = e2eeFlag();
  const isPublic = list.visibility === 'public';
  const status = useSpaceStatus(list.id, on && !isPublic);
  const plain = stillPlain(list);
  useSealIfDue(list, on && !isPublic && list.mine && (!list.e2e || plain));
  if (!on) return null;
  if (isPublic) {
    return <E2EEBadge public compact={!list.mine} {...(list.mine ? { onMakePrivate: () => makePrivateAndEncrypt(list, onMakePrivate) } : {})} />;
  }
  // The record may say end-to-end late (a member's device made the space's key after it was read), so
  // its space's status counts too: words still plain are never shown as "End-to-end".
  const moving = plain || (status?.value.e2e === true && list.sealed !== true && Boolean(list.title || list.notes));
  return <E2EEBadge status={moving ? MOVING : status} compact />;
}

/** This device's keys (off, locked, on…), once lib/e2ee has loaded; null until then. */
function useKeysState(wanted: boolean): E2EEState | null {
  const [state, setState] = useState<ReadonlySignal<E2EEState> | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void loadE2EE()
      .then((lib) => {
        if (live) setState(lib.e2ee.state);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [wanted]);
  return state?.value ?? null;
}

/**
 * In place of the lines, when this device can't open the list: "Turn on" for
 * someone who hasn't turned encryption on (added to an end-to-end list), else
 * "Approve this device".
 */
export function ListLocked({ list }: Readonly<{ list: SealedList }>) {
  const keys = useKeysState(list.locked === true);
  if (!list.locked) return null;
  return <LockedNotice reason={keys === 'off' ? 'off' : 'locked'} />;
}

/** Lists tried in this tab (a list not ready yet is tried again on the next visit). */
const tried = new Set<string>();

/** An owner's private list, not end-to-end yet: move it once its space can be (with keys on this device, once per tab). */
function useSealIfDue(list: SealedList, wanted: boolean): void {
  useEffect(() => {
    if (!wanted || tried.has(list.id)) return;
    tried.add(list.id);
    void keysOn()
      .then(async (lib) => (lib ? (await import('./migrate')).moveList(list.id) : false))
      .catch(() => undefined);
  }, [list.id, wanted]);
}
