// Automatic tags (✦) on one file or folder: the ones on it, each with why it
// is there and Remove, and the ones taken off by hand, each with "Put the
// automatic tag back". Shown in the Tags dialog and on its own when a ✦ chip
// in a row is clicked. Changes apply at once (with Undo), and the folder
// listing is read again so the rows follow.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog, openDialog, type DialogSlot } from '@kit/dialog';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { parentPath } from '@lib/files';
import { t } from '@lib/i18n';
import { autoName, autoWhy, putBackAuto, readAutoItem, readAutoTagIds, takeOffAuto, type AutoItem } from './data/autotags';
import { folderState, invalidate } from './data/folders';
import type { AutoTag, FileEntry } from './data/types';

type Load = { readonly state: 'loading' } | { readonly state: 'failed' } | { readonly state: 'ready'; readonly item: AutoItem };

/** The ✦ chip, outlined, with the "why" as its tooltip. */
export function AutoChipFor({ tag }: Readonly<{ tag: AutoTag }>) {
  return <Chip size="sm" label={autoName(tag.key)} class="tags-chip-auto" title={t('files.auto.chipTitle', { why: autoWhy(tag) })} />;
}

function tagFor(entry: FileEntry, key: string): AutoTag {
  return entry.autoTags?.find((tag) => tag.key === key) ?? { key, origin: null, at: null };
}

/** The automatic tags on `entry`, with Remove and Put back. Nothing when the person hid automatic tags. */
export function AutoTagsPart({ entry }: Readonly<{ entry: FileEntry }>) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    const stop = new AbortController();
    readAutoItem(entry.path, stop.signal).then(
      (item) => setLoad({ state: 'ready', item }),
      () => {
        if (!stop.signal.aborted) setLoad({ state: 'failed' });
      },
    );
    return () => stop.abort();
  }, [entry.path, round]);

  if (load.state === 'loading') return <Skeleton lines={2} class="files-auto-loading" />;
  if (load.state === 'failed') return <p class="files-hint">{t('files.auto.loadFailed')}</p>;
  const { item } = load;
  if (item.hidden || (!item.tags.length && !item.removed.length)) return null;

  const idOf = async (key: string): Promise<number> => {
    const ids = await readAutoTagIds(folderState(parentPath(entry.path)).value.folder);
    const id = ids[key];
    if (!id) throw new Error(t('files.auto.failed'));
    return id;
  };
  const changed = () => {
    invalidate([parentPath(entry.path)]);
    setRound((value) => value + 1);
  };
  const putBack = async (key: string) => {
    await putBackAuto(await idOf(key), entry.path);
    changed();
  };
  const takeOff = async (key: string) => {
    await takeOffAuto(await idOf(key), entry.path);
    changed();
    toast({ message: t('tags.auto.removed', { name: entry.name }), undo: () => putBack(key) });
  };
  const failed = () => toast({ message: t('files.auto.failed'), tone: 'error' });

  return (
    <section class="files-auto" aria-label={t('tags.auto.title')}>
      <p class="files-hint">{t('tags.auto.private')}</p>
      {item.tags.length ? (
        <ul class="files-auto-list">
          {item.tags.map((key) => (
            <li key={key} class="files-auto-row">
              <AutoChipFor tag={tagFor(entry, key)} />
              <span class="files-auto-why">{autoWhy(tagFor(entry, key))}</span>
              <Button size="xs" variant="ghost" icon="x" aria-label={t('files.auto.removeNamed', { tag: autoName(key) })} onClick={() => takeOff(key)} onError={failed}>
                {t('files.auto.remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {item.removed.length ? (
        <>
          <p class="files-hint">{t('tags.auto.removedTitle')}</p>
          <ul class="files-auto-list">
            {item.removed.map((key) => (
              <li key={key} class="files-auto-row files-auto-removed">
                <AutoChipFor tag={tagFor(entry, key)} />
                <Button size="xs" variant="ghost" icon="undo" onClick={() => putBack(key)} onError={failed}>
                  {t('tags.auto.putBack')}
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

function AutoTagsDialog({ slot, entry }: Readonly<{ slot: DialogSlot<true>; entry: FileEntry }>) {
  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('files.auto.title', { name: entry.name })}
      size="md"
      footer={
        <Button variant="primary" onClick={() => slot.done(true)}>
          {t('core.action.close')}
        </Button>
      }
    >
      <AutoTagsPart entry={entry} />
    </Dialog>
  );
}

/** The automatic tags on one entry, on their own (a click on a ✦ chip). */
export async function showAutoTags(entry: FileEntry): Promise<void> {
  await openDialog<true>((slot) => <AutoTagsDialog slot={slot} entry={entry} />);
}
