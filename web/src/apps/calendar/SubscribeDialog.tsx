// Subscribe to a calendar feed (https or webcal): Aird fetches it on a
// schedule into a calendar of its own. Also lists subscriptions to refresh,
// rename or remove.
import { useEffect, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { Dialog } from '@kit/dialog';
import { Select, TextField } from '@kit/field';
import type { ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { isEngineError } from '@engine';
import { TAG_COLORS } from '@kit/tokens';
import { formatInstant, formatLocale } from '@lib/time';
import { t } from '@shell';
import { failureText } from './data';
import { cssColor } from './model/colors';
import { feedUrl, loadSubscriptions, missing, NotAvailable, refreshSubscription, subscribe, subscriptions, unsubscribe } from './server';
import type { Subscription } from './server';

const REFRESH: readonly number[] = [60, 360, 1440, 10080];

/** The server's reasons (a feed's lastError, or why it refused a subscription), in words. */
const FEED_PROBLEMS = {
  bad_url: 'calendar.feed.badLink',
  noncanonical_ip: 'calendar.feed.badLink',
  bad_scheme: 'calendar.feed.badLink',
  bad_port: 'calendar.feed.badLink',
  userinfo: 'calendar.feed.badLink',
  blocked_address: 'calendar.feed.badLink',
  too_many_redirects: 'calendar.feed.redirects',
  not_icalendar: 'calendar.feed.notCalendar',
  too_large: 'calendar.feed.tooBig',
  feed_too_large: 'calendar.feed.tooBig',
  too_many_events: 'calendar.feed.tooManyEvents',
  dns: 'calendar.feed.unreachable',
  network: 'calendar.feed.unreachable',
  timeout: 'calendar.feed.unreachable',
  calendar_missing: 'calendar.feed.calendarGone',
  calendar_unavailable: 'calendar.feed.calendarUnavailable',
  calendar_rejected: 'calendar.feed.calendarRejected',
  calendar_read_only: 'calendar.feed.readOnly',
  already_subscribed: 'calendar.feed.already',
  too_many_subscriptions: 'calendar.feed.tooMany',
  no_mailbox: 'calendar.feed.noMailbox',
  name_too_long: 'calendar.feed.nameTooLong',
} as const;

export function feedProblem(code: string | null | undefined): string {
  const text = code ?? '';
  const http = /^http_(\d{3})$/.exec(text);
  if (http) {
    const status = Number(http[1]);
    if (status === 404 || status === 410) return t('calendar.feed.notFound');
    if (status === 401 || status === 403) return t('calendar.feed.signIn');
    if (status >= 500) return t('calendar.feed.unreachable');
    return t('calendar.feed.refused', { status });
  }
  return Object.hasOwn(FEED_PROBLEMS, text) ? t(FEED_PROBLEMS[text as keyof typeof FEED_PROBLEMS]) : t('calendar.feed.other');
}

/** Why subscribing failed. */
function subscribeProblem(failure: unknown): string {
  if (failure instanceof NotAvailable) return t('calendar.subscribe.missing');
  if (!isEngineError(failure) || failure.code === 'offline') return failureText(failure);
  if (failure.code === 'rate_limited') return t('calendar.feed.tooOften');
  return feedProblem(failure.message);
}

/** How a subscription's last fetch went, and what it holds. */
function fetchState(item: Subscription): string {
  if (item.state === 'error') return t('calendar.subscribe.failed', { error: feedProblem(item.lastError) });
  if (item.state === 'pending' || !item.lastFetched) return t('calendar.subscribe.pending');
  const parts = [
    t('calendar.subscribe.fetched', { when: formatInstant(Date.parse(item.lastFetched), { dateStyle: 'medium', timeStyle: 'short' }, undefined, formatLocale()) }),
    t('calendar.subscribe.events', { count: item.eventCount }),
  ];
  if (item.skippedCount) parts.push(t('calendar.subscribe.skipped', { count: item.skippedCount }));
  return parts.join(' · ');
}

async function checkNow(item: Subscription): Promise<void> {
  try {
    await refreshSubscription(item.id);
    toast(t('calendar.subscribe.checking', { name: item.name }));
  } catch (failure) {
    const soon = isEngineError(failure) && failure.code === 'rate_limited';
    toast({ message: soon ? t('calendar.subscribe.tooSoon', { name: item.name }) : failureText(failure), tone: 'error' });
  }
}

export function SubscribeDialog({ onClose, onImport }: Readonly<{ onClose: () => void; onImport: () => void }>) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [refresh, setRefresh] = useState('1440');
  const [color, setColor] = useState<TagColor>('teal');
  const [error, setError] = useState<string | null>(null);
  const unavailable = missing.value.has('subscriptions');
  const list = subscriptions.value;
  useEffect(() => {
    void loadSubscriptions();
  }, []);
  const refreshOptions: ChoiceOption<string>[] = REFRESH.map((minutes) => ({ value: String(minutes), label: t(`calendar.subscribe.every${minutes}` as `calendar.subscribe.every${60 | 360 | 1440 | 10080}`) }));

  async function save() {
    const feed = feedUrl(url);
    if (!feed) {
      setError(t('calendar.import.badUrl'));
      throw new Error('url');
    }
    setError(null);
    try {
      await subscribe({ url: feed, name: name.trim() || new URL(feed).hostname, refreshMinutes: Number(refresh), color: cssColor(color) });
      toast(t('calendar.subscribe.done'));
      onClose();
    } catch (failure) {
      setError(subscribeProblem(failure));
      throw failure;
    }
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('calendar.subscribe.title')}
      size="md"
      variant="sheet"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('calendar.cancel')}
          </Button>
          {unavailable ? null : (
            <Button variant="primary" icon="link" onClick={save} onError={() => undefined} disabled={!url.trim()}>
              {t('calendar.subscribe.save')}
            </Button>
          )}
        </>
      }
    >
      <div class="flex flex-col gap-3">
        {unavailable ? (
          <div class="cal-subpanel flex flex-col gap-2">
            <p class="text-sm">{t('calendar.subscribe.missing')}</p>
            <div>
              <Button size="sm" icon="upload" onClick={onImport}>
                {t('calendar.subscribe.importInstead')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <p class="text-fg-muted text-sm">{t('calendar.subscribe.intro')}</p>
            {error ? (
              <p class="text-fg-error flex items-center gap-2 text-sm" role="alert">
                <Icon name="circle-alert" size={16} />
                {error}
              </p>
            ) : null}
            <TextField label={t('calendar.subscribe.url')} type="url" placeholder="webcal:// · https://" value={url} onValue={setUrl} autoFocus required />
            <TextField label={t('calendar.subscribe.name')} value={name} onValue={setName} />
            <Select<string> label={t('calendar.subscribe.refresh')} options={refreshOptions} value={refresh} onChange={setRefresh} />
            <fieldset class="flex flex-col gap-1">
              <legend class="kit-field-label">{t('calendar.calendarDialog.color')}</legend>
              <div class="flex flex-wrap gap-1">
                {TAG_COLORS.map((tone) => (
                  <Chip key={tone} size="sm" color={tone} label={t(`calendar.color.${tone}`)} selected={tone === color} onClick={() => setColor(tone)} />
                ))}
              </div>
            </fieldset>
          </>
        )}
        {list?.length ? (
          <section class="flex flex-col gap-2" aria-labelledby="cal-subs">
            <h3 id="cal-subs" class="font-semibold">
              {t('calendar.subscribe.yours')}
            </h3>
            <ul class="flex flex-col gap-2">
              {list.map((item) => (
                <li key={item.id} class="flex items-center gap-2">
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span class="truncate">{item.name}</span>
                    <span class="text-fg-muted truncate text-xs">
                      {fetchState(item)}
                    </span>
                  </span>
                  <IconButton icon="refresh" size="sm" variant="ghost" label={t('calendar.subscribe.refreshNow', { name: item.name })} onClick={() => checkNow(item)} />
                  <IconButton
                    icon="trash"
                    size="sm"
                    variant="ghost"
                    label={t('calendar.subscribe.remove', { name: item.name })}
                    onClick={async () => {
                      const body = item.createdCalendar ? t('calendar.subscribe.removeBody') : t('calendar.subscribe.removeEventsBody');
                      const ok = await confirmDialog({ title: t('calendar.subscribe.removeTitle', { name: item.name }), body, confirmLabel: t('calendar.subscribe.removeConfirm'), danger: true });
                      if (ok) await unsubscribe(item.id, false);
                    }}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Dialog>
  );
}
