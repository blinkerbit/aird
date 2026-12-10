// "Add to a share…": pick one of your shares (or one you may change) and put
// the selected files in it.
import { useEffect, useState } from 'preact/hooks';
import type { ActionResult } from '@contracts/actions';
import { Button } from '@kit/button';
import { Dialog, openDialog } from '@kit/dialog';
import type { DialogSlot } from '@kit/dialog';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Spinner } from '@kit/states';
import { t } from '@shell';
import { listShares, updateShare } from './api';
import { registerShareIcons } from './icons';
import { matches } from './MineList';
import type { Share } from './model';
import { isExpired } from './model';
import { accessLabel, shareIcon, shareTitle } from './parts';
import { newestShares, putShare } from './store';

function Chooser({ slot, count }: Readonly<{ slot: DialogSlot<Share>; count: number }>) {
  const [list, setList] = useState<readonly Share[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState('');
  const load = async () => {
    setFailed(false);
    try {
      const { mine, withMe } = await listShares();
      setList(newestShares([...mine, ...withMe.filter((share) => share.canEditFiles)]).filter((share) => share.kind !== 'tag' && !isExpired(share)));
    } catch {
      setFailed(true);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const shown = list?.filter((share) => matches(share, text)) ?? [];
  return (
    <Dialog open={slot.open} onClose={() => slot.done(null)} onClosed={slot.closed} title={t('share.add.title', { count })} size="md" footer={<Button variant="ghost" onClick={() => slot.done(null)}>{t('share.cancel')}</Button>}>
      <ChooserBody list={list} failed={failed} shown={shown} text={text} onText={setText} onRetry={() => void load()} onPick={(share) => slot.done(share)} />
    </Dialog>
  );
}

interface BodyProps {
  readonly list: readonly Share[] | null;
  readonly failed: boolean;
  readonly shown: readonly Share[];
  readonly text: string;
  readonly onText: (text: string) => void;
  readonly onRetry: () => void;
  readonly onPick: (share: Share) => void;
}

function ChooserBody({ list, failed, shown, text, onText, onRetry, onPick }: Readonly<BodyProps>) {
  if (failed) return <ErrorState title={t('share.mine.failed')} onRetry={onRetry} />;
  if (list === null) return <Spinner label={t('share.loading')} />;
  if (list.length === 0) return <EmptyState icon="share" title={t('share.add.none')} />;
  return (
    <div class="share-add">
      <SearchField label={t('share.mine.search')} hideLabel placeholder={t('share.mine.search')} value={text} onValue={onText} size="sm" />
      <ul class="share-rows">
        {shown.map((share) => (
          <li key={share.id} class="share-row">
            <button type="button" class="share-row-main" onClick={() => onPick(share)}>
              <Icon name={shareIcon(share)} size={20} />
              <span class="share-row-text">
                <span class="share-row-title">{shareTitle(share)}</span>
                <span class="share-row-sub">{accessLabel(share)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export async function addToShare(paths: readonly string[]): Promise<ActionResult | void> {
  registerShareIcons();
  const share = await openDialog<Share>((slot) => <Chooser slot={slot} count={paths.length} />);
  if (!share) return;
  const before = share.paths;
  const added = paths.filter((path) => !before.includes(path));
  if (!added.length) return { message: t('share.add.already', { name: shareTitle(share) }) };
  const next = [...before, ...added];
  await updateShare(share.id, { paths: next });
  putShare({ ...share, paths: next });
  return {
    message: t('share.add.done', { count: added.length, name: shareTitle(share) }),
    undo: async () => {
      await updateShare(share.id, { paths: [...before] });
      putShare({ ...share, paths: [...before] });
    },
  };
}
