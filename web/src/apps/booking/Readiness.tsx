// Whether guests can book a page, and what to do when they can't: a page needs a
// meeting type that is on and listed, and some open hours. Like Calendly, the
// fix is one click away.
import type { BookingPage } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { t } from '@shell';
import * as api from './api';
import { DAYS } from './api';
import { hidden, putType } from './store';

export interface PageGaps {
  /** No meeting type that is on and listed on the page. */
  readonly noTypes: boolean;
  /** The listed types are all secret links: the page itself shows nothing. */
  readonly onlySecret: boolean;
  /** No weekly day has hours and no date adds any. */
  readonly noHours: boolean;
}

export function pageGaps(page: BookingPage, gone: ReadonlySet<string> = hidden.value): PageGaps {
  const on = page.types.filter((type) => type.active && !gone.has(type.id));
  const listed = on.filter((type) => !type.secret);
  const weekly = DAYS.some((day) => (page.weekly[day] ?? []).length > 0);
  const dated = page.exceptions.some((exception) => exception.intervals.length > 0);
  return { noTypes: listed.length === 0, onlySecret: listed.length === 0 && on.length > 0, noHours: !weekly && !dated };
}

/** Guests can't book anything from the page's own link. */
export function notBookable(page: BookingPage, gone?: ReadonlySet<string>): boolean {
  const gaps = pageGaps(page, gone);
  return gaps.noTypes || gaps.noHours;
}

const QUICK_SLUG = '30min';

/** Add the usual 30-minute video call to *page*, on and listed; resolves once it is shown. */
export async function addQuickType(page: BookingPage): Promise<void> {
  const taken = page.types.some((type) => type.slug === QUICK_SLUG);
  try {
    const saved = await api.createType(page.id, {
      title: t('booking.ready.quickTitle'),
      ...(taken ? {} : { slug: QUICK_SLUG }),
      durationMinutes: 30,
      location: { kind: 'meet' },
      position: (page.types.length + 1) * 10,
    });
    putType(saved);
    toast({ message: t('booking.ready.added', { title: saved.title }), tone: 'success' });
  } catch (error) {
    toast({ message: t('booking.error.saveFailed'), tone: 'error' });
    throw error;
  }
}

/** The one-click fix: add a 30-minute meeting. */
export function QuickTypeButton({ page, online, variant = 'primary' }: Readonly<{ page: BookingPage; online: boolean; variant?: 'primary' | 'secondary' }>) {
  return (
    <Button variant={variant} size="sm" icon="plus" disabled={!online} onClick={() => addQuickType(page)}>
      {t('booking.ready.addQuick')}
    </Button>
  );
}

/** Shown above the page's tabs while guests would find nothing to book. */
export function ReadinessBanner({ page, online, onAddType, onHours }: Readonly<{ page: BookingPage; online: boolean; onAddType: () => void; onHours: () => void }>) {
  const gaps = pageGaps(page);
  if (!gaps.noTypes && !gaps.noHours) return null;
  return (
    <div class="booking-ready" role="status" aria-live="polite">
      {gaps.noTypes ? (
        <div class="booking-ready-item">
          <Icon name="circle-alert" size={18} />
          <div class="booking-ready-body">
            <p class="booking-ready-text">{gaps.onlySecret ? t('booking.ready.onlySecret') : t('booking.ready.noTypes')}</p>
            <div class="booking-ready-actions">
              <QuickTypeButton page={page} online={online} />
              <Button size="sm" variant="secondary" disabled={!online} onClick={onAddType}>
                {t('booking.ready.addType')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {gaps.noHours ? (
        <div class="booking-ready-item">
          <Icon name="circle-alert" size={18} />
          <div class="booking-ready-body">
            <p class="booking-ready-text">{t('booking.ready.noHours')}</p>
            <div class="booking-ready-actions">
              <Button size="sm" variant="secondary" icon="clock" onClick={onHours}>
                {t('booking.ready.setHours')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
