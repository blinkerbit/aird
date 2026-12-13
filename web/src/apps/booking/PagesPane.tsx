// The booking pages: a list beside the open page (a stack on phones).
import { useState } from 'preact/hooks';
import type { BookingPage } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Panes } from '@kit/layout';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { navigate, t } from '@shell';
import { PageCreateDialog } from './PageForm';
import { PageEditor } from './PageEditor';
import { notBookable } from './Readiness';
import { bookingUrl } from './routes';
import { DetailMissing, DetailLoading, RowLink } from './parts';
import { hidden, loadPages, pageById, pages, pagesState } from './store';

export function PagesPane({ pageId, online }: Readonly<{ pageId: string | null; online: boolean }>) {
  const [creating, setCreating] = useState(false);
  const state = pagesState.value;
  const shown = pages.value.filter((page) => !hidden.value.has(page.id));
  const page = pageById(pageId);
  let detail = null;
  if (pageId) {
    if (page && !hidden.value.has(page.id)) detail = <PageEditor key={page.id} page={page} online={online} />;
    else if (state === 'ready' || state === 'error') detail = <DetailMissing message={t('booking.pages.missing')} back={bookingUrl({})} />;
    else detail = <DetailLoading />;
  }

  return (
    <>
      <Panes
        class="booking-panes"
        list={
          <PageList
            pages={shown}
            state={state}
            selected={pageId}
            online={online}
            onCreate={() => setCreating(true)}
          />
        }
        detail={detail}
        empty={<EmptyState icon="calendar-clock" title={t('booking.pages.pick')} body={t('booking.pages.pickBody')} />}
      />
      <PageCreateDialog open={creating} onClose={() => setCreating(false)} onCreated={(created) => navigate(bookingUrl({ page: created.id }))} />
    </>
  );
}

interface PageListProps {
  pages: readonly BookingPage[];
  state: string;
  selected: string | null;
  online: boolean;
  onCreate: () => void;
}

function PageList({ pages: list, state, selected, online, onCreate }: Readonly<PageListProps>) {
  const create = (
    <Button variant="primary" size="sm" icon="plus" disabled={!online} onClick={onCreate}>
      {t('booking.pages.new')}
    </Button>
  );
  let body;
  if (state === 'error' && !list.length) {
    body = <ErrorState title={t('booking.pages.loadFailed')} onRetry={() => loadPages(true)} />;
  } else if (state !== 'ready' && !list.length) {
    body = (
      <div class="p-3" aria-busy="true">
        <span class="sr-only">{t('booking.loading')}</span>
        <Skeleton lines={4} />
      </div>
    );
  } else if (!list.length) {
    body = <EmptyState icon="calendar-clock" title={t('booking.pages.none')} body={t('booking.pages.noneBody')} action={create} />;
  } else {
    body = (
      <ul class="booking-list" aria-label={t('booking.pages.list')}>
        {list.map((page) => {
          const types = page.types.length;
          return (
            <li key={page.id}>
              <RowLink href={bookingUrl({ page: page.id })} current={page.id === selected}>
                <span class="booking-row-icon" aria-hidden="true">
                  <Icon name="calendar-clock" size={18} />
                </span>
                <span class="booking-row-main">
                  <span class="booking-row-title">{page.title}</span>
                  <span class="booking-row-sub">{page.url}</span>
                </span>
                <span class="booking-row-end">
                  {page.active ? null : <span class="booking-chip kit-tone-neutral">{t('booking.off')}</span>}
                  {page.active && notBookable(page) ? (
                    <span class="booking-chip kit-tone-amber" title={t('booking.ready.notBookableHint')}>
                      <Icon name="circle-alert" size={12} />
                      {t('booking.ready.notBookable')}
                    </span>
                  ) : null}
                  <span class="text-xs text-fg-muted">{types === 1 ? t('booking.pages.oneType') : t('booking.pages.types', { count: types })}</span>
                </span>
              </RowLink>
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <div class="booking-list-pane">
      <div class="booking-list-head">
        <h2 class="booking-list-title">{t('booking.pages.title')}</h2>
        {list.length ? create : null}
      </div>
      {body}
    </div>
  );
}
