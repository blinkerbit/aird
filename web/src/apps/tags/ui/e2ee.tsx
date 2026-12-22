// End to end on the Tags screen (flag e2ee only): the badge beside a tag
// ("End-to-end", or "Not end-to-end yet: waiting for Ben" on a shared tag),
// "This needs your keys" where a name couldn't be opened here, and the
// background pass that puts names where they belong (docs/build-notes/e2ee-built-G.md).
import { useEffect, useState } from 'preact/hooks';
import type { ReadonlySignal } from '@preact/signals';
import type { SpaceStatus } from '@lib/e2ee/types';
import { E2EEBadge, LockedNotice } from '@kit/e2ee';
import { t } from '@shell';
import type { Items, MyTag, Overview } from '../data/api';
import { resealTag } from '../data/api';
import { e2eeFlag, tagSpace, tagsE2EE } from '../e2ee/names';
import { resealPass, sharedAfter } from '../e2ee/save';

const SEALED_STATUS: SpaceStatus = { e2e: true, ready: true, waiting: [], epoch: 0 };

/** The space whose status the badge follows: a shared tag's own, else where its name was sealed. */
function badgeSpace(tag: Items['tag'], mine: MyTag | null): string | null {
  const shared = mine ? sharedAfter(mine, {}) : !tag.mine;
  if (shared) return tagSpace(tag.id);
  return tag.sealed ? (tag.nameSpace ?? mine?.nameSpace ?? null) : null;
}

export function TagLock({ tag, mine }: Readonly<{ tag: Items['tag']; mine: MyTag | null }>) {
  const flag = e2eeFlag();
  const space = flag ? badgeSpace(tag, mine) : null;
  const [status, setStatus] = useState<ReadonlySignal<SpaceStatus> | null>(null);
  const [deviceOn, setDeviceOn] = useState(true);
  useEffect(() => {
    if (!flag) return undefined;
    let live = true;
    void tagsE2EE().then((lib) => {
      if (!live || !lib) return;
      setDeviceOn(lib.e2ee.state.value === 'on');
      if (!space) return;
      try {
        const handle = lib.space(space);
        setStatus(handle.status);
        void handle.refresh().catch(() => undefined);
      } catch {
        // Not a space id this device can ask about.
      }
    });
    return () => {
      live = false;
    };
  }, [flag, space]);
  if (!flag) return null;
  if (tag.locked) return <LockedNotice compact reason={deviceOn ? 'no_key' : 'locked'} class="tags-e2e-locked" />;
  if (!space) return null;
  const shown = status ?? (tag.sealed ? SEALED_STATUS : null);
  if (!shown) return null;
  // A shared tag whose space isn't end to end yet keeps its name readable; say so to its owner.
  const plainShared = !!mine && !tag.sealed && sharedAfter(mine, {});
  return (
    <div class="tags-e2e">
      <E2EEBadge status={shown} />
      {plainShared && !(status?.value.e2e ?? false) ? <p class="tags-view-sub">{t('tags.e2e.sharedPlain')}</p> : null}
    </div>
  );
}

/** Once per overview: your names that aren't where they belong are put right, then `onChanged`. */
export function useNamesKeptRight(overview: Overview | undefined, onChanged: () => void): void {
  useEffect(() => {
    if (!overview || !e2eeFlag()) return undefined;
    let live = true;
    void resealPass(overview, resealTag).then(
      (changed) => {
        if (live && changed) onChanged();
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [overview]);
}
