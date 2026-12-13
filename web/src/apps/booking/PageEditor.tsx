// One booking page, open: its meeting types, its hours and its settings, with
// its link to copy or open.
import { useState } from 'preact/hooks';
import type { BookingPage } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { MenuButton } from '@kit/menu';
import { TabPanel, Tabs } from '@kit/tabs';
import { confirmDialog } from '@kit/dialog';
import { navigate, t } from '@shell';
import * as api from './api';
import { AvailabilityEditor } from './AvailabilityEditor';
import { absoluteUrl, copyLink } from './format';
import { PageDetails } from './PageForm';
import { ReadinessBanner } from './Readiness';
import { DetailHeader } from './parts';
import { bookingUrl } from './routes';
import { forgetPage, removeLater } from './store';
import { TypeDialog } from './TypeDialog';
import { TypesEditor } from './TypesEditor';

type Part = 'types' | 'hours' | 'details';

export function PageEditor({ page, online }: Readonly<{ page: BookingPage; online: boolean }>) {
  const [part, setPart] = useState<Part>('types');
  const [adding, setAdding] = useState(false);
  const idBase = `booking-page-${page.id}`;

  const remove = async () => {
    const ok = await confirmDialog({
      title: t('booking.page.deleteTitle', { title: page.title }),
      body: t('booking.page.deleteBody'),
      confirmLabel: t('booking.delete'),
      danger: true,
    });
    if (!ok) return;
    navigate(bookingUrl({}), { replace: true });
    removeLater({
      id: page.id,
      message: t('booking.page.deleted', { title: page.title }),
      send: () => api.deletePage(page.id),
      explain: (error) => (isEngineError(error, 'conflict') && error.message === 'open_bookings' ? t('booking.page.hasBookings', { title: page.title }) : null),
      onSent: () => forgetPage(page.id),
    });
  };

  return (
    <article class="booking-detail" aria-labelledby={`${idBase}-title`}>
      <DetailHeader
        title={<span id={`${idBase}-title`}>{page.title}</span>}
        sub={absoluteUrl(page.url)}
        back={bookingUrl({})}
        actions={
          <>
            <Button size="sm" icon="copy" onClick={() => copyLink(page.url)}>
              {t('booking.copyLink')}
            </Button>
            <a class="btn btn-sm kit-btn kit-btn-secondary" href={page.url} target="_blank" rel="noopener">
              <Icon name="external-link" size={16} />
              {t('booking.open')}
              <span class="sr-only">{t('booking.newTab')}</span>
            </a>
            <MenuButton
              label={t('booking.page.more')}
              size="sm"
              variant="ghost"
              disabled={!online}
              entries={[{ id: 'delete', label: t('booking.page.delete'), icon: 'trash', danger: true, run: remove }]}
            />
          </>
        }
      />
      {page.active ? null : (
        <p class="booking-note" role="note">
          <Icon name="eye-off" size={16} />
          <span>{t('booking.page.offNote')}</span>
        </p>
      )}
      <ReadinessBanner page={page} online={online} onAddType={() => setAdding(true)} onHours={() => setPart('hours')} />
      <Tabs
        idBase={idBase}
        label={t('booking.page.parts')}
        variant="pill"
        size="sm"
        class="booking-subtabs"
        items={[
          { id: 'types', label: t('booking.page.typesTab'), icon: 'list-checks', badge: page.types.length || undefined },
          { id: 'hours', label: t('booking.page.hoursTab'), icon: 'clock' },
          { id: 'details', label: t('booking.page.detailsTab'), icon: 'settings' },
        ]}
        value={part}
        onChange={(id) => setPart(id as Part)}
      />
      <TabPanel idBase={idBase} id="types" active={part === 'types'} class="booking-part">
        <TypesEditor page={page} online={online} />
      </TabPanel>
      <TabPanel idBase={idBase} id="hours" active={part === 'hours'} class="booking-part">
        <AvailabilityEditor page={page} online={online} />
      </TabPanel>
      <TabPanel idBase={idBase} id="details" active={part === 'details'} class="booking-part">
        <PageDetails page={page} online={online} />
      </TabPanel>
      <TypeDialog page={page} type={null} open={adding} onClose={() => setAdding(false)} />
    </article>
  );
}
