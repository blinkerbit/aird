// A "shared" mark in Files, clicked (share.details): the links that include
// that path, to copy or turn off without leaving Files. The server says which
// links include it, by the same rule that puts the mark in file listings (a
// shared folder above it, a tag share, file filters). Loaded by actions.ts
// when the action runs.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import type { DialogSlot } from '@kit/dialog';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { navigate, t } from '@shell';
import type { ShareLists } from './api';
import { sharesForPath } from './api';
import { registerShareIcons } from './icons';
import { ShareRow } from './MineList';
import type { Share } from './model';
import { baseName, cleanPath } from './model';
import { loadShares, newestShares, shares } from './store';

/** The server's matches, as the full rows from your lists where it has them (expiry, owner), newest first. */
export function fullRows(matched: readonly Share[], lists: ShareLists | null): Share[] {
  const full = new Map([...(lists?.mine ?? []), ...(lists?.withMe ?? [])].map((share) => [share.id, share]));
  return newestShares(matched.map((share) => full.get(share.id) ?? share));
}

interface Props {
  readonly slot: DialogSlot<true>;
  readonly path: string;
}

function DetailsView({ slot, path }: Readonly<Props>) {
  const name = baseName(path);
  const [found, setFound] = useState<readonly Share[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = () => {
    const stop = new AbortController();
    setFailed(false);
    // Your lists are asked again too: the mark in Files may be newer than this tab.
    Promise.all([sharesForPath(path, stop.signal), loadShares(true)]).then(
      ([matched]) => {
        if (!stop.signal.aborted) setFound(fullRows(matched, shares.value));
      },
      () => {
        if (!stop.signal.aborted) setFailed(true);
      },
    );
    return () => stop.abort();
  };
  useEffect(load, []);

  const go = (url: string) => {
    slot.done(null);
    navigate(url);
  };
  const manage = (id: string) => go(`/share?id=${encodeURIComponent(id)}`);
  const forget = (id: string) => setFound((now) => now?.filter((share) => share.id !== id) ?? null);
  let body;
  if (failed) {
    body = <ErrorState title={t('share.mine.failed')} onRetry={load} />;
  } else if (!found) {
    body = (
      <div class="share-details-wait">
        <Spinner label={t('share.loading')} />
      </div>
    );
  } else if (found.length) {
    body = (
      <ul class="share-rows" aria-label={t('share.details.list', { name })}>
        {found.map((share) => (
          <ShareRow key={share.id} share={share} onOpen={manage} onRevoked={() => forget(share.id)} />
        ))}
      </ul>
    );
  } else {
    body = <EmptyState icon="link" title={t('share.details.noneTitle', { name })} body={t('share.details.noneBody')} />;
  }

  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('share.details.title', { name })}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={() => go(`/share?path=${encodeURIComponent(path)}`)}>
            {t('share.details.all')}
          </Button>
          <Button variant="primary" onClick={() => slot.done(null)}>
            {t('share.details.done')}
          </Button>
        </>
      }
    >
      {body}
    </Dialog>
  );
}

/** The links that include `path` (from Files' top folder, '/'-separated); resolves when closed. */
export async function openSharedDetails(path: string): Promise<void> {
  registerShareIcons();
  await openDialog<true>((slot) => <DetailsView slot={slot} path={cleanPath(path)} />);
}
