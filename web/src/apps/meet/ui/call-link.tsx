// "Copy link with call key" for an end-to-end meeting (docs/build-notes/e2ee-built-H.md):
// the meeting's link with its call key in the fragment (#ck=…&ce=…), for an
// invited person whose device doesn't have the meeting's keys yet. Browsers never
// send the fragment to the server. Shown only with the e2ee flag on, on a device
// that holds keys, for a meeting whose space is end-to-end.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { toast } from '@kit/toast';
import { t } from '@shell';
import type { Meeting } from '../data/api';
import { meetRoom } from '../data/join';
import { keysOn, meetSpace } from '../data/sealed';
import { neverE2E, useKeysOn } from './e2ee';

/** The link with the newest epoch's call key, or a rejection when this device can't make one. */
export async function linkWithCallKey(id: string, link: string): Promise<string> {
  const lib = await keysOn();
  if (!lib) throw new Error('call key: no keys on this device');
  const space = lib.space(meetSpace(id));
  const room = meetRoom(id);
  // The newest epoch first (rotating when the server asks), then its key.
  await space.callKey(room);
  const epoch = space.epoch;
  const key = await space.callKey(room, epoch);
  const { callFragment } = await import('@lib/calls/e2ee');
  const fragment = callFragment(key, epoch);
  key.fill(0);
  return `${link.split('#')[0] ?? link}#${fragment}`;
}

async function copyText(text: string): Promise<void> {
  const clipboard = (navigator as Partial<Navigator>).clipboard;
  if (typeof clipboard?.writeText !== 'function') throw new Error('clipboard');
  await clipboard.writeText(text);
}

/** Whether the meeting's space is end-to-end, as this device's keys see it. */
function useSpaceE2E(meeting: Pick<Meeting, 'id' | 'visibility' | 'kind'>): boolean {
  const keys = useKeysOn();
  const never = neverE2E(meeting);
  const [e2e, setE2E] = useState(false);
  useEffect(() => {
    if (!keys || never || !meeting.id) return;
    let live = true;
    let stop: (() => void) | null = null;
    void keysOn().then((lib) => {
      if (!lib || !live) return;
      stop = lib.space(meetSpace(meeting.id)).status.subscribe((status) => setE2E(status.e2e));
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [keys, never, meeting.id]);
  return keys && !never && e2e;
}

export function CallKeyLink({ meeting, link }: Readonly<{ meeting: Pick<Meeting, 'id' | 'visibility' | 'kind'>; link: string }>) {
  const shown = useSpaceE2E(meeting);
  if (!shown) return null;
  const copy = async () => {
    try {
      await copyText(await linkWithCallKey(meeting.id, link));
      toast({ message: t('meet.callLink.copied'), tone: 'success' });
    } catch (error) {
      toast({ message: t('meet.callLink.failed'), tone: 'error' });
      throw error;
    }
  };
  return (
    <Button icon="lock" variant="ghost" title={t('meet.callLink.hint')} onClick={copy}>
      {t('meet.callLink.copy')}
    </Button>
  );
}
