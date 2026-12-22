// End-to-end bits of Meet's screens (docs/build-notes/e2ee-built-G.md "Meetings"): the
// badge beside a meeting's title, and whether this device holds keys (for the
// dialog's notes). Both do nothing while the e2ee flag is off.
import type { ReadonlySignal } from '@preact/signals';
import { useEffect, useState } from 'preact/hooks';
import { E2EEBadge } from '@kit/e2ee';
import type { SpaceStatus } from '@lib/e2ee/types';
import type { Meeting } from '../data/api';
import { e2eeFlag, keysOn, meetSpace } from '../data/sealed';

/** What a meeting whose title is sealed shows before its space has answered. */
const SEALED_STATUS: SpaceStatus = { e2e: true, ready: true, waiting: [], epoch: 1 };

/** Meetings anyone in the organisation can open, and booked ones, are never end-to-end. */
export function neverE2E(meeting: Pick<Meeting, 'visibility' | 'kind'>): boolean {
  return meeting.visibility !== 'private' || meeting.kind === 'booking';
}

/** True once this device holds keys ('on'); false with the flag off, until then, or when it never does. */
export function useKeysOn(): boolean {
  const flag = e2eeFlag();
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!flag) return;
    let live = true;
    void keysOn().then((lib) => {
      if (live) setOn(lib !== null);
    });
    return () => {
      live = false;
    };
  }, [flag]);
  return flag && on;
}

/** "End-to-end", "Not end-to-end yet: waiting for …" or "Public: not end-to-end", with the flag on. */
export function MeetE2EEBadge({ meeting, compact }: Readonly<{ meeting: Pick<Meeting, 'id' | 'visibility' | 'kind' | 'e2e'>; compact?: boolean }>) {
  const flag = e2eeFlag();
  const never = neverE2E(meeting);
  const [status, setStatus] = useState<ReadonlySignal<SpaceStatus> | null>(null);
  useEffect(() => {
    if (!flag || never || !meeting.id) return;
    let live = true;
    void keysOn().then((lib) => {
      if (!lib || !live) return;
      const handle = lib.space(meetSpace(meeting.id));
      setStatus(handle.status);
      void handle.refresh().catch(() => undefined);
    });
    return () => {
      live = false;
    };
  }, [flag, never, meeting.id]);
  if (!flag) return null;
  if (never) return <E2EEBadge public compact={compact} />;
  if (!status) return meeting.e2e ? <E2EEBadge status={SEALED_STATUS} compact={compact} /> : null;
  return <E2EEBadge status={status} compact={compact} />;
}
