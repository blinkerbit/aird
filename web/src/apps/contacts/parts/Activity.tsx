// What you have to do with someone: the latest mail between you and the
// meetings coming up with them. Both are live queries, kept current.
import { useMemo } from 'preact/hooks';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { useQuery, useRow, type Where } from '@engine';
import { formatInstant, fromISODate, toInstant } from '@lib/time';
import { navigate, openCommandBar, t } from '@shell';
import { useContacts } from '../context';
import { emailsOf, type Card } from '../model/card';

const LIMIT = 5;

interface MailRow {
  readonly id: string;
  readonly subject?: string | null;
  readonly from?: readonly { readonly name?: string | null; readonly email?: string | null }[] | null;
  readonly receivedAt?: string;
}

interface EventRow {
  readonly id: string;
  readonly title?: string | null;
  readonly start?: string;
  readonly timeZone?: string | null;
  readonly showWithoutTime?: boolean;
}

function go(url: string) {
  return (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    navigate(url);
  };
}

function MailItem({ where, id, locale }: Readonly<{ where: Where; id: string; locale: string }>) {
  const mail = useRow<MailRow & { id: string } & Record<string, unknown>>(where, id);
  if (!mail) return null;
  const url = `/mail?account=${encodeURIComponent(where.account)}&email=${encodeURIComponent(id)}`;
  const sender = mail.from?.[0];
  const when = mail.receivedAt ? formatInstant(Date.parse(mail.receivedAt), { day: 'numeric', month: 'short' }, undefined, locale) : '';
  return (
    <li>
      <a class="contacts-activity-item" href={url} onClick={go(url)}>
        <Icon name="mail" size={16} class="text-fg-muted" />
        <span class="contacts-activity-text">
          <span class="contacts-activity-title">{mail.subject?.trim() || t('contacts.activity.noSubject')}</span>
          <span class="contacts-activity-sub text-fg-muted">{sender?.name || sender?.email || ''}</span>
        </span>
        <span class="contacts-activity-when text-fg-muted">{when}</span>
      </a>
    </li>
  );
}

function eventTime(event: EventRow, locale: string): string {
  const start = event.start ?? '';
  const date = fromISODate(start.slice(0, 10));
  if (!date) return '';
  if (event.showWithoutTime) return formatInstant(Date.UTC(date.year, date.month - 1, date.day), { weekday: 'short', day: 'numeric', month: 'short' }, 'UTC', locale);
  const [hour = 0, minute = 0] = start.slice(11, 16).split(':').map(Number);
  const zone = event.timeZone || 'UTC';
  let at: number;
  try {
    at = toInstant(date, { hour, minute }, zone);
  } catch {
    at = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
  }
  return formatInstant(at, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }, undefined, locale);
}

function EventItem({ where, id, locale }: Readonly<{ where: Where; id: string; locale: string }>) {
  const event = useRow<EventRow & { id: string } & Record<string, unknown>>(where, id);
  if (!event) return null;
  const url = `/calendar?account=${encodeURIComponent(where.account)}&event=${encodeURIComponent(id)}`;
  return (
    <li>
      <a class="contacts-activity-item" href={url} onClick={go(url)}>
        <Icon name="calendar" size={16} class="text-fg-muted" />
        <span class="contacts-activity-text">
          <span class="contacts-activity-title">{event.title?.trim() || t('contacts.activity.noTitle')}</span>
        </span>
        <span class="contacts-activity-when text-fg-muted">{eventTime(event, locale)}</span>
      </a>
    </li>
  );
}

function ActivityList({ title, ids, status, empty, children }: Readonly<{ title: string; ids: readonly string[]; status: string; empty: string; children: (id: string) => preact.ComponentChildren }>) {
  return (
    <div class="contacts-activity-block">
      <h4 class="contacts-activity-heading">{title}</h4>
      {status === 'loading' && !ids.length ? <Spinner size="sm" label={t('contacts.activity.loading')} /> : null}
      {status === 'error' && !ids.length ? <p class="text-fg-error text-sm">{t('contacts.activity.failed')}</p> : null}
      {status === 'ready' && !ids.length ? <p class="text-fg-muted text-sm">{empty}</p> : null}
      {ids.length ? <ul class="contacts-activity-list">{ids.map((id) => children(id))}</ul> : null}
    </div>
  );
}

function RecentMail({ account, emails, locale }: Readonly<{ account: string; emails: readonly string[]; locale: string }>) {
  const where: Where = { source: 'jmap', account, type: 'Email' };
  const view = useQuery({
    ...where,
    filter: { operator: 'OR', conditions: emails.flatMap((email) => [{ from: email }, { to: email }, { cc: email }]) },
    sort: [{ property: 'receivedAt', isAscending: false }],
    properties: ['subject', 'from', 'receivedAt', 'threadId'],
    pageSize: LIMIT,
  });
  const ids = view.ids.slice(0, LIMIT).filter((id): id is string => typeof id === 'string');
  return (
    <ActivityList title={t('contacts.activity.mail')} ids={ids} status={view.status} empty={t('contacts.activity.noMail')}>
      {(id) => <MailItem key={id} where={where} id={id} locale={locale} />}
    </ActivityList>
  );
}

function UpcomingEvents({ account, emails, locale }: Readonly<{ account: string; emails: readonly string[]; locale: string }>) {
  const where: Where = { source: 'jmap', account, type: 'CalendarEvent' };
  // From the start of this hour, so the query stays the same while the page is open.
  const after = useMemo(() => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000).toISOString().replace('.000Z', 'Z'), []);
  const view = useQuery({
    ...where,
    filter: { operator: 'AND', conditions: [{ operator: 'OR', conditions: emails.map((email) => ({ participant: email })) }, { after }] },
    sort: [{ property: 'start', isAscending: true }],
    properties: ['title', 'start', 'duration', 'timeZone', 'showWithoutTime'],
    pageSize: LIMIT,
  });
  const ids = view.ids.slice(0, LIMIT).filter((id): id is string => typeof id === 'string');
  return (
    <ActivityList title={t('contacts.activity.events')} ids={ids} status={view.status} empty={t('contacts.activity.noEvents')}>
      {(id) => <EventItem key={id} where={where} id={id} locale={locale} />}
    </ActivityList>
  );
}

export function Activity({ card }: Readonly<{ card: Card }>) {
  const data = useContacts();
  const emails = emailsOf(card).slice(0, 4);
  if (!emails.length || card.id.startsWith('#')) return null;
  return (
    <section class="contacts-section" aria-label={t('contacts.activity.title')}>
      <h3 class="contacts-section-title">
        <Icon name="history" size={16} />
        <span>{t('contacts.activity.title')}</span>
      </h3>
      <div class="contacts-activity">
        {data.mailAccount ? <RecentMail account={data.mailAccount} emails={emails} locale={data.locale} /> : null}
        {data.calendarAccount ? <UpcomingEvents account={data.calendarAccount} emails={emails} locale={data.locale} /> : null}
      </div>
      <Button variant="link" size="sm" icon="search" onClick={() => openCommandBar(emails[0] ?? '')}>
        {t('contacts.activity.searchAll')}
      </Button>
    </section>
  );
}
