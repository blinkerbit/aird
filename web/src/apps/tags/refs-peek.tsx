// A '#tag' reference's peek: the tag in its colour (an automatic one as its
// ✦ chip), how many things have it and what they are, who it's from, and
// "Open" for the tag's view in Tags. The colour and the counts come from the
// overview (kept a minute); the item count from the reference's own answer
// shows at once.
import { useEffect, useState } from 'preact/hooks';
import type { RefPeekProps } from '@contracts/refs';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { closePeek, closeRefViewer } from '@kit/ref';
import { Skeleton } from '@kit/states';
import { refsUser } from '@lib/refs/config';
import { navigate, t } from '@shell';
import { AutoChip } from './ui/auto';
import { autoKeyOf, tagHref, tagOverview, tagsOf, type TagInfo } from './refs';

const KINDS = ['files', 'lists', 'polls', 'meetings'] as const;

function useTag(id: string): { readonly tag: TagInfo | null; readonly done: boolean } {
  const [state, setState] = useState<{ id: string; tag: TagInfo | null; done: boolean }>({ id: '', tag: null, done: false });
  useEffect(() => {
    let live = true;
    tagOverview().then(
      (data) => {
        if (live) setState({ id, tag: tagsOf(data).find((tag) => String(tag.id) === id) ?? null, done: true });
      },
      () => {
        if (live) setState({ id, tag: null, done: true });
      },
    );
    return () => {
      live = false;
    };
  }, [id]);
  return state.id === id ? state : { tag: null, done: false };
}

export default function TagPeek({ item }: RefPeekProps) {
  const id = item.entity?.id ?? '';
  const { tag, done } = useTag(id);
  const autoKey = tag?.autoKey ?? autoKeyOf(item.title);
  const count = typeof item.live?.items === 'number' ? item.live.items : (tag?.count ?? 0);
  const color = tag?.color ?? 'neutral';
  const title = autoKey ? t(`tags.auto.name.${autoKey}`) : item.title;
  // Someone else's tag, shared with you: whose it is.
  const owner = tag?.owner ?? (item.owner && item.owner !== refsUser() ? item.owner : '');
  const aboutKey = `tags.auto.about.${autoKey}` as const;
  const about = autoKey ? t(aboutKey) : '';
  const counts = tag?.counts;
  const href = tagHref(item);
  return (
    <div class="flex flex-col gap-3" data-auto={autoKey ? '' : undefined}>
      <div class="flex flex-wrap items-center gap-2">
        {autoKey ? <AutoChip ruleKey={autoKey} color={color} size="md" /> : <Chip label={title} icon="tag" color={color} />}
        <span class="text-sm text-fg-muted">{t('tags.rail.items', { count })}</span>
      </div>
      {about && about !== aboutKey ? <p class="text-sm text-fg-muted">{about}</p> : null}
      {owner ? <p class="text-sm text-fg-muted">{t('tags.rail.from', { owner })}</p> : null}
      {!done ? <Skeleton lines={1} class="p-0" /> : null}
      {counts && count > 0 ? (
        <ul class="flex flex-wrap gap-x-3 gap-y-1 text-sm" aria-label={t('tags.view.counts')}>
          {KINDS.filter((kind) => counts[kind] > 0).map((kind) => (
            <li key={kind}>{t(`tags.count.${kind}`, { count: counts[kind] })}</li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button
          size="sm"
          variant="primary"
          icon="tag"
          onClick={() => {
            closePeek();
            closeRefViewer();
            navigate(href);
          }}
        >
          {t('core.refs.open')}
        </Button>
      </div>
    </div>
  );
}
