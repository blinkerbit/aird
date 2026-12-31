// Tags (/tags): your tags, the ones others put you on and the admin's on one
// side; the open one (/tags?tag=<id>, or ?abac=<name> for an admin tag), with
// everything it is on, on the other. Old links (/tagged/<name>) open the tag of
// that name. On phones the tag takes the screen and Back returns to the list.
import { useEffect, useId, useState } from 'preact/hooks';
import type { RouteProps } from '@contracts/section';
import { Button } from '@kit/button';
import { confirmDialog } from '@kit/dialog';
import { Panes } from '@kit/layout';
import { EmptyState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useMe } from '@shell';
import type { MyTag, Overview } from './data/api';
import { deleteTag, getOverview, resolveName, total, useLoad } from './data/api';
import { useNamesKeptRight } from './ui/e2ee';
import { AbacView } from './ui/AbacView';
import { Rail } from './ui/Rail';
import { TagDialog } from './ui/TagDialog';
import { TagView } from './ui/TagView';

interface Editing {
  readonly tag: MyTag | null;
  readonly name?: string;
}

function Unknown({ name, onCreate }: Readonly<{ name: string; onCreate: () => void }>) {
  return (
    <EmptyState
      icon="tag"
      title={t('tags.unknown.title', { name })}
      body={t('tags.unknown.body')}
      action={
        <Button variant="secondary" icon="plus" onClick={onCreate}>
          {t('tags.unknown.create', { name })}
        </Button>
      }
    />
  );
}

async function removeTag(tag: MyTag, reload: () => void): Promise<void> {
  const count = total(tag.counts);
  const body = tag.people.length ? t('tags.delete.bodyShared', { count, names: tag.people.join(', ') }) : t('tags.delete.body', { count });
  const sure = await confirmDialog({ title: t('tags.delete.title', { name: tag.name }), body, confirmLabel: t('tags.menu.delete'), danger: true });
  if (!sure) return;
  try {
    await deleteTag(tag.id);
  } catch {
    toast({ message: t('tags.delete.failed'), tone: 'error' });
    return;
  }
  toast({ message: t('tags.deleted', { name: tag.name }) });
  reload();
  navigate('/tags', { replace: true });
}

/** The pane for what the address asks for. */
function Detail({ overview, name, tagId, abac, version, admin, actions }: Readonly<{
  overview: Overview | undefined;
  name: string | null;
  tagId: number | null;
  abac: string | null;
  version: number;
  admin: boolean;
  actions: { onEdit: (tag: MyTag) => void; onDelete: (tag: MyTag) => void; onCreate: (name: string) => void; onChanged: () => void };
}>) {
  if (name) {
    // /tagged/<name>: the screen moves on to the tag once the tags are known.
    if (!overview || resolveName(overview, name)) return <Skeleton lines={6} />;
    return <Unknown name={name} onCreate={() => actions.onCreate(name)} />;
  }
  if (tagId) {
    const mine = overview?.tags.find((tag) => tag.id === tagId) ?? null;
    return <TagView key={tagId} id={tagId} mine={mine} version={version} onChanged={actions.onChanged} onEdit={actions.onEdit} onDelete={actions.onDelete} />;
  }
  return abac ? <AbacView key={abac} name={abac} admin={admin} /> : null;
}

export default function TagsScreen({ params, query }: Readonly<RouteProps>) {
  const headingId = useId();
  const admin = useMe()?.user.isAdmin ?? false;
  const overview = useLoad('overview', getOverview);
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  const [version, setVersion] = useState(0);
  const name = params['name'] ?? null;
  const tagId = Number.parseInt(query['tag'] ?? '', 10) || null;
  const abac = query['abac'] || null;

  // /tagged/<name>: open that tag by name once the tags are known.
  const target = name && overview.data ? resolveName(overview.data, name) : null;
  useEffect(() => {
    if (target) navigate(target, { replace: true });
  }, [target]);

  // The command bar's "New tag" (?new=1): open the dialog, keep the open tag.
  useEffect(() => {
    if (query['new'] !== '1') return;
    setEditing({ tag: null });
    navigate(tagId ? `/tags?tag=${tagId}` : '/tags', { replace: true });
  }, [query['new']]);

  const changed = () => {
    overview.reload();
    setVersion((value) => value + 1);
  };
  // End to end: names not yet where they belong are put right in the background.
  useNamesKeptRight(overview.data, changed);
  const actions = {
    onEdit: (tag: MyTag) => setEditing({ tag }),
    onDelete: (tag: MyTag) => void removeTag(tag, overview.reload),
    onCreate: (wanted: string) => setEditing({ tag: null, name: wanted }),
    onChanged: overview.reload,
  };

  return (
    <section class="tags-screen" aria-labelledby={headingId}>
      <header class="tags-header">
        <div class="min-w-0">
          <h1 id={headingId} class="tags-title">
            {t('tags.title')}
          </h1>
          <p class="tags-lead">{t('tags.lead')}</p>
        </div>
        <Button variant="primary" icon="plus" onClick={() => setEditing({ tag: null })} title={t('tags.new.shortcut')}>
          {t('tags.new')}
        </Button>
      </header>
      <Panes
        class="tags-panes"
        detailLabel={t('tags.view.detail')}
        list={<Rail overview={overview} selected={{ tag: tagId, abac }} onNew={() => setEditing({ tag: null })} onEdit={actions.onEdit} onDelete={actions.onDelete} />}
        detail={name || tagId || abac ? <Detail overview={overview.data} name={name} tagId={tagId} abac={abac} version={version} admin={admin} actions={actions} /> : null}
        empty={<EmptyState icon="tag" title={t('tags.pick.title')} body={t('tags.pick.body')} />}
      />
      <TagDialog
        open={editing !== undefined}
        tag={editing?.tag ?? null}
        {...(editing?.name ? { name: editing.name } : {})}
        taken={overview.data?.tags.map((tag) => tag.name) ?? []}
        onClose={() => setEditing(undefined)}
        onSaved={changed}
      />
    </section>
  );
}
