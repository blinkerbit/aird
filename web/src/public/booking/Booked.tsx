// A booking as the guest sees it once made: when and where, add-to-calendar
// links, and where to change it. A booking waiting for email confirmation says
// to check the inbox instead; a request waits for the host to approve it.
import type { ComponentChildren } from 'preact';
import type { BookingGuestView } from '@contracts/wire.generated';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { formatInstant } from '@lib/time';
import { LOCATION_ICON, LOCATION_KEY, whenText } from './format';
import { eventOf, googleLink, outlookLink } from './links';

/** The calendar event's description: who with, and the link to change it. */
export function eventDetails(view: BookingGuestView, origin: string): string {
  const lines = [t('public-booking.event.with', { host: view.host.name })];
  if (view.location.detail) lines.push(view.location.detail);
  if (view.location.url) lines.push(t('public-booking.event.join', { url: view.location.url }));
  if (view.manageUrl) lines.push(t('public-booking.event.manage', { url: origin + view.manageUrl }));
  return lines.join('\n');
}

export function Summary({ view, zone }: Readonly<{ view: BookingGuestView; zone: string }>) {
  const { kind, detail, url } = view.location;
  return (
    <dl class="bk-summary">
      <div>
        <dt>{t('public-booking.summary.what')}</dt>
        <dd>{t('public-booking.summary.meeting', { title: view.title, host: view.host.name })}</dd>
      </div>
      <div>
        <dt>{t('public-booking.summary.when')}</dt>
        <dd>
          {whenText(view.start, view.end, zone)}
          <span class="block text-sm text-fg-muted">{t('public-booking.summary.zone', { zone: zone.replaceAll('_', ' ') })}</span>
        </dd>
      </div>
      <div>
        <dt>{t('public-booking.summary.where')}</dt>
        <dd>
          <span class="inline-flex items-center gap-1">
            <Icon name={LOCATION_ICON[kind]} size={16} />
            {t(LOCATION_KEY[kind])}
          </span>
          {detail ? <span class="block whitespace-pre-line">{detail}</span> : null}
          {url && view.state === 'confirmed' ? (
            <a class="bk-link block" href={url} target="_blank" rel="noopener noreferrer">
              {t('public-booking.summary.joinLink')}
              <span class="sr-only">{t('public-booking.newTab')}</span>
            </a>
          ) : null}
        </dd>
      </div>
    </dl>
  );
}

function CalendarLinks({ view }: Readonly<{ view: BookingGuestView }>) {
  const event = eventOf(view, eventDetails(view, globalThis.location.origin), t('public-booking.event.title', { title: view.title, host: view.host.name }));
  const link = (href: string, label: string, icon: string, download?: boolean): ComponentChildren => (
    <a class="btn kit-btn kit-btn-secondary btn-sm" href={href} {...(download ? { download: 'meeting.ics' } : { target: '_blank', rel: 'noopener noreferrer' })}>
      <Icon name={icon} size={16} />
      {label}
      {download ? null : <span class="sr-only">{t('public-booking.newTab')}</span>}
    </a>
  );
  return (
    <div class="bk-add">
      <h3 class="bk-add-title">{t('public-booking.add.title')}</h3>
      <div class="bk-add-links">
        {link(googleLink(event), t('public-booking.add.google'), 'calendar-days')}
        {link(outlookLink(event), t('public-booking.add.outlook'), 'calendar-days')}
        {view.icsUrl ? link(view.icsUrl, t('public-booking.add.apple'), 'download', true) : null}
      </div>
    </div>
  );
}

export function Booked({ view, zone, heading, manageLink = true }: Readonly<{ view: BookingGuestView; zone: string; heading?: string; manageLink?: boolean }>) {
  if (view.state === 'unconfirmed') {
    const until = view.holdExpiresAt ? formatInstant(Date.parse(view.holdExpiresAt), { hour: 'numeric', minute: '2-digit' }, zone) : '';
    return (
      <section class="bk-done" aria-labelledby="bk-done-title">
        <span class="bk-done-icon bk-done-wait" aria-hidden="true">
          <Icon name="mail" size={28} />
        </span>
        <h2 id="bk-done-title" class="bk-done-title" tabIndex={-1}>
          {t('public-booking.done.checkEmail')}
        </h2>
        <p>{t('public-booking.done.checkEmailBody', { email: view.guest.email })}</p>
        {until ? <p class="text-fg-muted">{t('public-booking.done.holdUntil', { time: until })}</p> : null}
        <Summary view={view} zone={zone} />
      </section>
    );
  }
  if (view.state === 'requested') {
    return (
      <section class="bk-done" aria-labelledby="bk-done-title">
        <span class="bk-done-icon bk-done-wait" aria-hidden="true">
          <Icon name="clock" size={28} />
        </span>
        <h2 id="bk-done-title" class="bk-done-title" tabIndex={-1}>
          {t('public-booking.done.requested', { host: view.host.name })}
        </h2>
        <p>{t('public-booking.done.requestedBody', { email: view.guest.email, host: view.host.name })}</p>
        <Summary view={view} zone={zone} />
        {manageLink && view.manageUrl ? (
          <p class="text-sm">
            {t('public-booking.done.changeRequest')}{' '}
            <a class="bk-link" href={view.manageUrl}>
              {t('public-booking.done.manageRequest')}
            </a>
          </p>
        ) : null}
      </section>
    );
  }
  return (
    <section class="bk-done" aria-labelledby="bk-done-title">
      <span class="bk-done-icon" aria-hidden="true">
        <Icon name="circle-check" size={28} />
      </span>
      <h2 id="bk-done-title" class="bk-done-title" tabIndex={-1}>
        {heading ?? t('public-booking.done.booked')}
      </h2>
      <p>{t('public-booking.done.bookedBody', { email: view.guest.email, host: view.host.name })}</p>
      <Summary view={view} zone={zone} />
      <CalendarLinks view={view} />
      {manageLink && view.manageUrl ? (
        <p class="text-sm">
          {t('public-booking.done.change')}{' '}
          <a class="bk-link" href={view.manageUrl}>
            {t('public-booking.done.manage')}
          </a>
        </p>
      ) : null}
    </section>
  );
}
