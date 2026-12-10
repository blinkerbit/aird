// An admin tag (ABAC rules: path patterns): the files of yours it covers.
// Admins get a link to the rules.
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { navigate, t } from '@shell';
import { getAbacItems, useLoad } from '../data/api';

const isGone = (error: unknown) => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'not_found';

export function AbacView({ name, admin }: Readonly<{ name: string; admin: boolean }>) {
  const found = useLoad(`abac:${name}`, (signal) => getAbacItems(name, signal));
  const data = found.data;
  if (!data) {
    if (found.error && isGone(found.error)) return <EmptyState icon="shield" title={t('tags.view.gone.title')} body={t('tags.abac.gone')} />;
    if (found.error) return <ErrorState title={t('tags.view.loadFailed')} onRetry={found.reload} />;
    return (
      <div class="tags-view" aria-busy="true">
        <Skeleton lines={6} />
      </div>
    );
  }
  const folders = data.files.filter((entry) => entry.folder).length;
  return (
    <article class="tags-view">
      <header class="tags-view-head">
        <Button variant="ghost" size="sm" icon="arrow-left" class="tags-back" onClick={() => navigate('/tags')}>
          {t('tags.view.back')}
        </Button>
        <div class="tags-view-title">
          <Chip size="md" icon="shield" color={data.tag.color} label={data.tag.name} />
          <p class="tags-view-sub">{t('tags.abac.note')}</p>
        </div>
        {admin ? (
          <div class="tags-view-tools">
            <a class="tags-link text-sm" href="/admin/tags">
              {t('tags.abac.manage')}
            </a>
          </div>
        ) : null}
      </header>
      {data.files.length ? (
        <>
          <ul class="tags-counts" aria-label={t('tags.view.counts')}>
            {data.files.length - folders ? (
              <li>
                <Chip size="sm" label={t('tags.count.files', { count: data.files.length - folders })} />
              </li>
            ) : null}
            {folders ? (
              <li>
                <Chip size="sm" label={t('tags.count.folders', { count: folders })} />
              </li>
            ) : null}
          </ul>
          <section class="tags-section" aria-label={t('tags.group.files')}>
            <h3 class="tags-section-title">{t('tags.group.files')}</h3>
            <ul class="tags-items">
              {data.files.map((entry) => (
                <li key={entry.key} class="tags-item">
                  <Icon name={entry.folder ? 'folder' : 'file-text'} size={18} class="tags-item-icon" />
                  <span class="min-w-0 flex-1">
                    <a class="tags-item-title tags-link" href={entry.url}>
                      {entry.name}
                    </a>
                    {entry.path === entry.name ? null : <span class="tags-item-sub">{entry.path}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </section>
          {data.truncated ? <p class="tags-quiet">{t('tags.abac.truncated', { count: data.files.length })}</p> : null}
        </>
      ) : (
        <EmptyState icon="shield" title={t('tags.abac.empty')} />
      )}
    </article>
  );
}
