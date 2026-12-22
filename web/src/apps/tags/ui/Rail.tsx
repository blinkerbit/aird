// Every tag you can open: yours, the ones others put you on, the admin's
// (path rules) and the automatic ones (✦) that are on something, with a search
// box. A right click on one of yours opens its menu.
import { useState } from 'preact/hooks';
import type { ComponentChildren, TargetedMouseEvent } from 'preact';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { SearchField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useContextMenu } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toneClass } from '@kit/tokens';
import { t } from '@shell';
import type { AutoRule, Loaded, MyTag, Overview } from '../data/api';
import { total } from '../data/api';
import { autoName } from './auto';
import type { TagActions } from './menu';
import { tagMenu } from './menu';

export interface Selected {
  readonly tag: number | null;
  readonly abac: string | null;
}

export interface RailProps extends TagActions {
  readonly overview: Loaded<Overview>;
  readonly selected: Selected;
  readonly onNew: () => void;
}

const matches = (name: string, text: string) => name.toLocaleLowerCase().includes(text.trim().toLocaleLowerCase());

function Row({ href, color, name, sub, current, icon, auto, onContextMenu }: Readonly<{ href: string; color: TagColor; name: string; sub: string; current: boolean; icon?: 'users' | 'shield'; auto?: boolean; onContextMenu?: (event: TargetedMouseEvent<HTMLAnchorElement>) => void }>) {
  return (
    <li>
      <a href={href} class="tags-rail-row" aria-current={current ? 'page' : undefined} onContextMenu={onContextMenu}>
        <span class={`tags-dot ${toneClass(color)}${auto ? ' tags-dot-auto' : ''}`} aria-hidden="true" />
        <span class="min-w-0 flex-1">
          <span class="tags-rail-title">{name}</span>
          <span class="tags-rail-sub">{sub}</span>
        </span>
        {icon ? <Icon name={icon} size={16} class="tags-rail-icon" /> : null}
      </a>
    </li>
  );
}

function mineSub(tag: MyTag): string {
  const items = t('tags.rail.items', { count: total(tag.counts) });
  if (tag.people.length) return `${items} · ${t('tags.rail.sharedWith', { count: tag.people.length })}`;
  return tag.groups?.length ? `${items} · ${t('tags.rail.groups', { count: tag.groups.length })}` : items;
}

/** Automatic tags worth listing: on, and on something. */
export function shownAuto(data: Overview): readonly (AutoRule & { readonly tagId: number })[] {
  return (data.auto ?? []).filter((rule): rule is AutoRule & { readonly tagId: number } => rule.on && rule.count > 0 && rule.tagId !== null);
}

function Group({ title, children }: Readonly<{ title: string; children: ComponentChildren }>) {
  return (
    <section class="tags-rail-group" aria-label={title}>
      <h2 class="tags-rail-heading">{title}</h2>
      <ul class="tags-rail-rows">{children}</ul>
    </section>
  );
}

function Lists({ data, text, selected, actions }: Readonly<{ data: Overview; text: string; selected: Selected; actions: TagActions & { openMenu: (event: TargetedMouseEvent<HTMLAnchorElement>, tag: MyTag) => void } }>) {
  const mine = data.tags.filter((tag) => matches(tag.name, text));
  const shared = data.shared.filter((tag) => matches(tag.name, text) || matches(tag.owner, text));
  const abac = data.abac.filter((tag) => matches(tag.name, text));
  const auto = shownAuto(data).filter((rule) => matches(autoName(rule.key), text) || matches(rule.key, text));
  if (!mine.length && !shared.length && !abac.length && !auto.length) {
    return <p class="tags-quiet">{t('tags.rail.noMatch', { text: text.trim() })}</p>;
  }
  return (
    <>
      {mine.length ? (
        <Group title={t('tags.rail.mine')}>
          {mine.map((tag) => (
            <Row key={tag.id} href={`/tags?tag=${tag.id}`} color={tag.color} name={tag.name} sub={mineSub(tag)} current={selected.tag === tag.id} {...(tag.people.length ? { icon: 'users' as const } : {})} onContextMenu={(event) => actions.openMenu(event, tag)} />
          ))}
        </Group>
      ) : null}
      {shared.length ? (
        <Group title={t('tags.rail.shared')}>
          {shared.map((tag) => (
            <Row key={tag.id} href={`/tags?tag=${tag.id}`} color={tag.color} name={tag.name} sub={`${t('tags.rail.from', { owner: tag.owner })} · ${t('tags.rail.items', { count: total(tag.counts) })}`} current={selected.tag === tag.id} />
          ))}
        </Group>
      ) : null}
      {abac.length ? (
        <Group title={t('tags.rail.abac')}>
          {abac.map((tag) => (
            <Row key={tag.name} href={`/tags?abac=${encodeURIComponent(tag.name)}`} color={tag.color} name={tag.name} sub={t('tags.rail.abacSub')} current={selected.abac === tag.name} icon="shield" />
          ))}
        </Group>
      ) : null}
      {auto.length ? (
        <Group title={t('tags.rail.auto')}>
          {auto.map((rule) => (
            <Row key={rule.key} href={`/tags?tag=${rule.tagId}`} color={rule.color} name={autoName(rule.key)} sub={t('tags.rail.items', { count: rule.count })} current={selected.tag === rule.tagId} auto />
          ))}
        </Group>
      ) : null}
    </>
  );
}

export function Rail({ overview, selected, onNew, onEdit, onDelete }: Readonly<RailProps>) {
  const [text, setText] = useState('');
  const menu = useContextMenu();
  const data = overview.data;

  if (!data) {
    return (
      <nav class="tags-rail" aria-label={t('tags.rail.label')} aria-busy={overview.loading ? 'true' : undefined}>
        {overview.error ? <ErrorState title={t('tags.error.load')} onRetry={overview.reload} /> : <Skeleton lines={8} />}
      </nav>
    );
  }
  const nothing = !data.tags.length && !data.shared.length && !data.abac.length && !shownAuto(data).length;
  const actions = {
    onEdit,
    onDelete,
    openMenu: (event: TargetedMouseEvent<HTMLAnchorElement>, tag: MyTag) => {
      event.preventDefault();
      menu.openAt({ x: event.clientX, y: event.clientY }, tagMenu(tag, { onEdit, onDelete }), tag.name);
    },
  };

  return (
    <nav class="tags-rail" aria-label={t('tags.rail.label')}>
      {nothing ? (
        <EmptyState
          icon="tag"
          title={t('tags.rail.empty.title')}
          body={t('tags.rail.empty.body')}
          action={
            <Button variant="secondary" icon="plus" onClick={onNew}>
              {t('tags.new')}
            </Button>
          }
        />
      ) : (
        <>
          <div class="tags-rail-top">
            <SearchField label={t('tags.rail.search')} hideLabel placeholder={t('tags.rail.search')} value={text} onValue={setText} size="sm" />
          </div>
          <Lists data={data} text={text} selected={selected} actions={actions} />
        </>
      )}
      <div class="tags-rail-foot">
        <IconButton icon="refresh" label={t('tags.rail.refresh')} onClick={overview.reload} disabled={overview.loading} />
      </div>
      {menu.element}
    </nav>
  );
}
