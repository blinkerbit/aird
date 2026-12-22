// What a poll shows about end-to-end encryption (only with the e2ee flag): the
// badge beside its question, "Public: not end-to-end" with "Make private and
// encrypt" for its organizer, and "This needs your keys" when this device
// can't open it. An organizer's private poll that isn't sealed yet is sealed
// as soon as everyone on it is ready, when the organizer opens it (here or in
// a reference's peek); "Turning on end-to-end" shows until it is.
import type { ReadonlySignal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { E2EEBadge, LockedNotice } from '@kit/e2ee';
import { loadE2EE } from '@kit/e2ee/lib';
import { toast } from '@kit/toast';
import type { SpaceStatus } from '@lib/e2ee/types';
import { t } from '@shell';
import { e2eeFlag, keysOn, pollSpace } from './sealed';

export interface SealedPoll {
  readonly id: string;
  readonly mine: boolean;
  readonly visibility: 'public' | 'private';
  /** Its space is end-to-end (as the record says: it may say so late). */
  readonly e2e?: boolean;
  /** Its question and labels are sealed (view.ts openPoll). */
  readonly sealed?: boolean;
  /** End-to-end, but its question or a label is still readable on the server (view.ts stillPlain). */
  readonly plainLeft?: boolean;
}

/** What the badge shows while a poll's space is end-to-end but its own words are not sealed yet. */
const MOVING: SpaceStatus = { e2e: false, ready: true, waiting: [], epoch: 0 };

function useSpaceStatus(pollId: string, wanted: boolean): ReadonlySignal<SpaceStatus> | null {
  const [status, setStatus] = useState<ReadonlySignal<SpaceStatus> | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void loadE2EE()
      .then((lib) => {
        if (!live) return;
        const handle = lib.space(pollSpace(pollId));
        setStatus(handle.status);
        // Keys kept on this device open the lines without asking the server, so the
        // status (end-to-end or not) is only known once it is asked.
        void handle.refresh().catch(() => undefined);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [pollId, wanted]);
  return status;
}

/** Make a public poll private, then seal it (now, when everyone on it is ready). */
export async function makePrivateAndEncrypt(poll: SealedPoll, makePrivate: () => Promise<void>): Promise<void> {
  try {
    await makePrivate();
    const { movePoll } = await import('./migrate');
    const moved = await movePoll(poll.id);
    toast({ message: moved ? t('polls.e2ee.makePrivate.done') : t('polls.e2ee.makePrivate.waiting'), tone: 'success' });
  } catch {
    toast({ message: t('polls.e2ee.makePrivate.failed'), tone: 'error' });
  }
}

export function PollBadge({ poll, onMakePrivate }: Readonly<{ poll: SealedPoll; onMakePrivate: () => Promise<void> }>) {
  const on = e2eeFlag();
  const isPublic = poll.visibility === 'public';
  const status = useSpaceStatus(poll.id, on && !isPublic);
  useSealIfDue(poll, on);
  if (!on) return null;
  if (isPublic) return <E2EEBadge public compact={!poll.mine} {...(poll.mine ? { onMakePrivate: () => makePrivateAndEncrypt(poll, onMakePrivate) } : {})} />;
  // Not "End-to-end" while its words are still readable on the server. The record may say end-to-end
  // late (a member's device made the space's key after it was read), so its space's status counts too.
  const moving = poll.plainLeft === true || (status?.value.e2e === true && poll.sealed !== true);
  return <E2EEBadge status={moving ? MOVING : status} compact />;
}

/** Polls tried in this tab (one not ready yet is tried again on the next visit). */
const tried = new Set<string>();

/**
 * The organizer's private poll that isn't sealed yet (not end-to-end, or
 * end-to-end with its words still plain): seal it once its space can be
 * end-to-end, with keys on this device, once per tab. The peek of a '%%'
 * reference calls this too, so a poll made in a chat is sealed when its
 * organizer opens it there.
 */
export function useSealIfDue(poll: SealedPoll | null | undefined, on = true): void {
  const wanted = on && !!poll && poll.mine && poll.visibility === 'private' && (!poll.e2e || poll.plainLeft === true);
  const id = poll?.id ?? '';
  useEffect(() => {
    if (!wanted || !id || tried.has(id)) return;
    tried.add(id);
    void keysOn()
      .then(async (lib) => (lib ? (await import('./migrate')).movePoll(id) : false))
      .catch(() => undefined);
  }, [id, wanted]);
}

/** Tests: try every poll again. */
export function forgetTried(): void {
  tried.clear();
}

export function PollLocked({ locked }: Readonly<{ locked: boolean }>) {
  return locked ? <LockedNotice /> : null;
}
