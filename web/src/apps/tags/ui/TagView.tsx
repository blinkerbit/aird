// One tag: who is on it (people and groups) and everything it is on (files
// and folders, polls, lists, meetings). Its owner can untag things here, with
// Undo; people on a tag see the owner's things they can open. Automatic tags
// open as AutoView.
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { IconName } from '@contracts/ui';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { FileItem, GroupInfo, ItemKind, Items, LinkedItem, MyTag } from '../data/api';
import { getItems, retag, untag, useLoad } from '../data/api';
import { groupLabel } from '../data/people';
import { AutoView } from './AutoView';
import { TagLock } from './e2ee';
import type { TagActions } from './menu';
import { tagMenu } from './menu';

export interface TagViewProps extends TagActions {
  readonly id: number;
  /** Your tag as the list knows it; null for one shared with you. */
  readonly mine: MyTag | null;
  /** Goes up after every change made elsewhere on the screen (a rename, new people): load again. */
  readonly version: number;
  /** Told after an untag, so the list's counts follow. */
  readonly onChanged: () => void;
}

interface Untag {
  readonly kind: ItemKind;
  readonly key: string;
  readonly name: string;
}

const isGone = (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_found';

export function Counts({ items }: Readonly<{ items: Pick<Items, 'files' | 'polls' | 'lists' | 'meetings'> }>) {
  const folders = items.files.filter((entry) => entry.folder).length;
  const counts: readonly [string, number][] = [
    ['files', items.files.length - folders],
    ['folders', folders],
    ['polls', items.polls.length],
    ['lists', items.lists.length],
    ['meetings', items.meetings.length],
  ];
  const shown = counts.filter(([, count]) => count > 0);
  if (!shown.length) return null;
  return (
    <ul class="tags-counts" aria-label={t('tags.view.counts')}>
      {shown.map(([kind, count]) => (
        <li key={kind}>
          <Chip size="sm" label={t(`tags.count.${kind}`, { count })} />
        </li>
      ))}
    </ul>
  );
}

function ItemRow({ icon, title, sub, url, gone, onUntag, untagLabel }: Readonly<{ icon: IconName; title: string; sub?: string; url: string; gone: boolean; onUntag?: () => void; untagLabel: string }>) {
  return (
    <li class="tags-item" data-gone={gone ? '' : undefined}>
      <Icon name={icon} size={18} class="tags-item-icon" />
      <span class="min-w-0 flex-1">
        {gone ? <span class="tags-item-title">{title}</span> : (
          <a class="tags-item-title tags-link" href={url}>
            {title}
          </a>
        )}
        {sub ? <span class="tags-item-sub">{sub}</span> : null}
      </span>
      {onUntag ? <IconButton icon="x" label={untagLabel} onClick={onUntag} /> : null}
    </li>
  );
}

function fileSub(entry: FileItem): string {
  if (!entry.exists) return t('tags.item.gone');
  return entry.folder ? t('tags.item.folderHint') : entry.path;
}

function FileRows({ files, untagOne }: Readonly<{ files: readonly FileItem[]; untagOne: ((what: Untag) => void) | null }>) {
  return (
    <>
      {files.map((entry) => {
        const sub = fileSub(entry);
        return (
          <ItemRow
            key={entry.key}
            icon={entry.folder ? 'folder' : 'file-text'}
            title={entry.name}
            sub={sub === entry.name ? '' : sub}
            url={entry.url}
            gone={!entry.exists}
            untagLabel={t('tags.item.untag', { name: entry.name })}
            {...(untagOne ? { onUntag: () => untagOne({ kind: 'file', key: entry.key, name: entry.name }) } : {})}
          />
        );
      })}
    </>
  );
}

const GROUPS: readonly { readonly group: 'polls' | 'lists' | 'meetings'; readonly kind: ItemKind; readonly icon: IconName }[] = [
  { group: 'polls', kind: 'poll', icon: 'vote' },
  { group: 'lists', kind: 'list', icon: 'list-checks' },
  { group: 'meetings', kind: 'meet', icon: 'video' },
];

function Linked({ entries, kind, icon, untagOne }: Readonly<{ entries: readonly LinkedItem[]; kind: ItemKind; icon: IconName; untagOne: ((what: Untag) => void) | null }>) {
  return (
    <>
      {entries.map((entry) => {
        const title = entry.title || t(entry.exists ? 'tags.item.unnamed' : 'tags.item.goneTitle');
        return (
          <ItemRow
            key={entry.key}
            icon={icon}
            title={title}
            {...(entry.exists ? {} : { sub: t('tags.item.gone') })}
            url={entry.url}
            gone={!entry.exists}
            untagLabel={t('tags.item.untag', { name: title })}
            {...(untagOne ? { onUntag: () => untagOne({ kind, key: entry.key, name: title }) } : {})}
          />
        );
      })}
    </>
  );
}

function Section({ title, children }: Readonly<{ title: string; children: ComponentChildren }>) {
  return (
    <section class="tags-section" aria-label={title}>
      <h3 class="tags-section-title">{title}</h3>
      <ul class="tags-items">{children}</ul>
    </section>
  );
}

/** One group on the tag: "@@Family · 5 people"; its members may open the names. */
function GroupChip({ group }: Readonly<{ group: GroupInfo }>) {
  const [open, setOpen] = useState(false);
  let label = groupLabel(group.name, group.members);
  if (group.state === 'gone') label = t('tags.groups.gone');
  const note = group.state === 'paused' ? t('tags.groups.paused') : '';
  return (
    <li class="tags-group" data-state={group.state}>
      <Chip size="sm" icon="users" label={label} {...(group.people ? { onClick: () => setOpen((was) => !was), selected: open } : {})} {...(note ? { title: note } : {})} />
      {note ? <span class="tags-group-note">{note}</span> : null}
      {open && group.people ? <span class="tags-group-people">{group.people.join(', ')}</span> : null}
    </li>
  );
}

function Groups({ mine }: Readonly<{ mine: MyTag | null }>) {
  const groups = mine?.groups ?? [];
  if (!groups.length) return null;
  const except = mine?.except ?? [];
  return (
    <div class="tags-groups">
      <ul class="tags-group-list" aria-label={t('tags.groups.label')}>
        {groups.map((group) => (
          <GroupChip key={group.id} group={group} />
        ))}
      </ul>
      {except.length ? <p class="tags-view-sub">{t('tags.groups.except', { names: except.join(', ') })}</p> : null}
    </div>
  );
}

function Head({ name, color, sub, mine, tag, actions }: Readonly<{ name: string; color: TagColor; sub: string; mine: MyTag | null; tag: Items['tag']; actions: TagActions }>) {
  return (
    <header class="tags-view-head">
      <Button variant="ghost" size="sm" icon="arrow-left" class="tags-back" onClick={() => navigate('/tags')}>
        {t('tags.view.back')}
      </Button>
      <div class="tags-view-title">
        <Chip size="md" icon="tag" color={color} label={name} />
        <p class="tags-view-sub">{sub}</p>
        <TagLock tag={tag} mine={mine} />
        <Groups mine={mine} />
      </div>
      {mine ? (
        <div class="tags-view-tools">
          <Button variant="secondary" size="sm" icon="pencil" onClick={() => actions.onEdit(mine)}>
            {t('tags.view.edit')}
          </Button>
          <MenuButton label={t('tags.view.menu')} entries={tagMenu(mine, actions)} />
        </div>
      ) : null}
    </header>
  );
}

function peopleLine(mine: MyTag | null, items: Items): string {
  if (!items.tag.mine) return t('tags.view.from', { owner: items.tag.owner });
  const people = mine?.people ?? items.tag.people ?? [];
  if (people.length) return t('tags.view.people', { names: people.join(', ') });
  return mine?.groups?.length ? t('tags.view.groups') : t('tags.view.onlyYou');
}

/** Untag one thing (the owner only), with Undo; null for people on someone else's tag. */
function useUntag(id: number, owner: boolean, reload: () => void, onChanged: () => void): ((what: Untag) => void) | null {
  if (!owner) return null;
  const after = () => {
    reload();
    onChanged();
  };
  const putBack = async (kind: ItemKind, key: string) => {
    try {
      await retag(id, kind, key);
    } catch {
      toast({ message: t('tags.item.retagFailed'), tone: 'error' });
    }
    after();
  };
  const untagOne = async ({ kind, key, name }: Untag) => {
    try {
      await untag(id, kind, key);
    } catch {
      toast({ message: t('tags.item.untagFailed'), tone: 'error' });
      return;
    }
    after();
    toast({ message: t('tags.item.untagged', { name }), undo: () => putBack(kind, key) });
  };
  return (what) => void untagOne(what);
}

function Body({ data, untagOne }: Readonly<{ data: Items; untagOne: ((what: Untag) => void) | null }>) {
  const empty = !data.files.length && !data.polls.length && !data.lists.length && !data.meetings.length;
  if (empty) return <EmptyState icon="tag" title={t('tags.view.empty.title')} body={data.tag.mine ? t('tags.view.empty.mine') : t('tags.view.empty.shared')} />;
  return (
    <>
      <Counts items={data} />
      {data.files.length ? (
        <Section title={t('tags.group.files')}>
          <FileRows files={data.files} untagOne={untagOne} />
        </Section>
      ) : null}
      {GROUPS.map(({ group, kind, icon }) =>
        data[group].length ? (
          <Section key={group} title={t(`tags.group.${group}`)}>
            <Linked entries={data[group]} kind={kind} icon={icon} untagOne={untagOne} />
          </Section>
        ) : null,
      )}
    </>
  );
}

export function TagView({ id, mine, version, onChanged, onEdit, onDelete }: Readonly<TagViewProps>) {
  const items = useLoad(`items:${id}`, (signal) => getItems(id, signal));
  useEffect(() => {
    if (version) items.reload();
  }, [version]);
  const untagOne = useUntag(id, items.data?.tag.mine ?? false, items.reload, onChanged);

  const data = items.data;
  if (!data) {
    if (items.error && isGone(items.error)) return <EmptyState icon="tag" title={t('tags.view.gone.title')} body={t('tags.view.gone.body')} />;
    if (items.error) return <ErrorState title={t('tags.view.loadFailed')} onRetry={items.reload} />;
    return (
      <div class="tags-view" aria-busy="true">
        <Skeleton lines={6} />
      </div>
    );
  }
  if (data.tag.auto) return <AutoView data={data} reload={items.reload} onChanged={onChanged} />;
  return (
    <article class="tags-view" aria-busy={items.loading ? 'true' : undefined}>
      <Head name={mine?.name ?? data.tag.name} color={mine?.color ?? data.tag.color} sub={peopleLine(mine, data)} mine={data.tag.mine ? mine : null} tag={data.tag} actions={{ onEdit, onDelete }} />
      <Body data={data} untagOne={untagOne} />
    </article>
  );
}
