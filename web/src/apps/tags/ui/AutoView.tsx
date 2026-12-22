// One automatic tag (/tags?tag=<id> of a ✦ tag): what it means, everything it
// is on with where each came from, taking it off one thing by hand (it stays
// off; Undo puts it back), the things it was taken off with "Put the automatic
// tag back", and its colour. Switching it off is in Profile → Tags.
import type { ComponentChildren } from 'preact';
import type { IconName } from '@contracts/ui';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import { EmptyState } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t } from '@shell';
import type { AutoKind, FileItem, Items, LinkedItem } from '../data/api';
import { putBack, untagAuto, updateTag } from '../data/api';
import { autoAbout, AutoChip, autoName, colorMenu, originText } from './auto';

interface Row {
  readonly kind: AutoKind;
  readonly key: string;
  readonly title: string;
  readonly sub: string;
  readonly url: string;
  readonly icon: IconName;
}

const GROUPS: readonly { readonly group: 'polls' | 'lists' | 'meetings' | 'lines' | 'mail' | 'events'; readonly kind: AutoKind; readonly icon: IconName }[] = [
  { group: 'polls', kind: 'poll', icon: 'vote' },
  { group: 'lists', kind: 'list', icon: 'list-checks' },
  { group: 'meetings', kind: 'meet', icon: 'video' },
  { group: 'lines', kind: 'line', icon: 'check' },
  { group: 'mail', kind: 'mail', icon: 'mail' },
  { group: 'events', kind: 'event', icon: 'calendar-days' },
];

function fileRow(entry: FileItem): Row {
  return { kind: 'file', key: entry.key, title: entry.name, sub: originText(entry.origin) || entry.path, url: entry.url, icon: entry.folder ? 'folder' : 'file-text' };
}

function linkedRow(entry: LinkedItem, kind: AutoKind, icon: IconName): Row {
  const sub = originText(entry.origin) || entry.list || '';
  return { kind, key: entry.key, title: entry.title || t('tags.item.unnamed'), sub, url: entry.url, icon };
}

function Section({ title, children }: Readonly<{ title: string; children: ComponentChildren }>) {
  return (
    <section class="tags-section" aria-label={title}>
      <h3 class="tags-section-title">{title}</h3>
      <ul class="tags-items">{children}</ul>
    </section>
  );
}

function ItemRow({ row, label, action, actionLabel }: Readonly<{ row: Row; label: string; action: () => void; actionLabel: string }>) {
  return (
    <li class="tags-item">
      <Icon name={row.icon} size={18} class="tags-item-icon" />
      <span class="min-w-0 flex-1">
        {row.url ? (
          <a class="tags-item-title tags-link" href={row.url}>
            {row.title}
          </a>
        ) : (
          <span class="tags-item-title">{row.title}</span>
        )}
        {row.sub && row.sub !== row.title ? <span class="tags-item-sub">{row.sub}</span> : null}
      </span>
      {label ? (
        <Button size="sm" variant="ghost" onClick={action}>
          {label}
        </Button>
      ) : (
        <IconButton icon="x" label={actionLabel} onClick={action} />
      )}
    </li>
  );
}

export interface AutoViewProps {
  readonly data: Items;
  readonly reload: () => void;
  /** Told after a change, so the list's counts follow. */
  readonly onChanged: () => void;
}

export function AutoView({ data, reload, onChanged }: Readonly<AutoViewProps>) {
  const key = data.tag.auto ?? '';
  const id = data.tag.id;
  const after = () => {
    reload();
    onChanged();
  };
  const restore = async (kind: AutoKind, itemKey: string) => {
    try {
      await putBack(id, kind, itemKey);
      toast({ message: t('tags.auto.restored', { name: autoName(key) }) });
    } catch {
      toast({ message: t('tags.item.retagFailed'), tone: 'error' });
    }
    after();
  };
  const takeOff = async (row: Row) => {
    try {
      await untagAuto(id, row.kind, row.key);
    } catch {
      toast({ message: t('tags.item.untagFailed'), tone: 'error' });
      return;
    }
    after();
    toast({ message: t('tags.auto.removed', { name: row.title }), undo: () => restore(row.kind, row.key) });
  };
  const recolor = async (color: TagColor) => {
    try {
      await updateTag(id, { color });
    } catch {
      toast({ message: t('tags.error.save'), tone: 'error' });
    }
    after();
  };

  const rows: { title: string; rows: readonly Row[] }[] = [
    { title: t('tags.group.files'), rows: data.files.map(fileRow) },
    ...GROUPS.map(({ group, kind, icon }) => ({ title: t(`tags.group.${group}`), rows: (data[group] ?? []).map((entry) => linkedRow(entry, kind, icon)) })),
  ].filter((section) => section.rows.length);
  const removed = data.removed ?? [];

  return (
    <article class="tags-view">
      <header class="tags-view-head">
        <Button variant="ghost" size="sm" icon="arrow-left" class="tags-back" onClick={() => navigate('/tags')}>
          {t('tags.view.back')}
        </Button>
        <div class="tags-view-title">
          <AutoChip ruleKey={key} color={data.tag.color} size="md" />
          <p class="tags-view-sub">{autoAbout(key)}</p>
          <p class="tags-view-sub">{t('tags.auto.private')}</p>
        </div>
        <div class="tags-view-tools">
          <MenuButton label={t('tags.auto.color')} variant="secondary" size="sm" entries={colorMenu(data.tag.color, (color) => void recolor(color))}>
            {t('tags.auto.color')}
          </MenuButton>
          <Button variant="secondary" size="sm" icon="settings" onClick={() => navigate('/profile/tags')}>
            {t('tags.auto.settings')}
          </Button>
        </div>
      </header>
      {rows.length ? (
        rows.map((section) => (
          <Section key={section.title} title={section.title}>
            {section.rows.map((row) => (
              <ItemRow key={`${row.kind}:${row.key}`} row={row} label="" actionLabel={t('tags.auto.takeOff', { name: row.title })} action={() => void takeOff(row)} />
            ))}
          </Section>
        ))
      ) : (
        <EmptyState icon="tag" title={t('tags.view.empty.title')} body={t('tags.auto.empty')} />
      )}
      {removed.length ? (
        <Section title={t('tags.auto.removedTitle')}>
          {removed.map((entry) => (
            <ItemRow
              key={`${entry.kind}:${entry.key}`}
              row={{ kind: entry.kind, key: entry.key, title: entry.key.split('/').pop() || entry.key, sub: entry.key, url: '', icon: 'tag' }}
              label={t('tags.auto.putBack')}
              actionLabel=""
              action={() => void restore(entry.kind, entry.key)}
            />
          ))}
        </Section>
      ) : null}
    </article>
  );
}
