// A guest's own booking, from the link in their email: see it, move it to
// another free time, or cancel it with a note to the host.
import { useEffect, useState } from 'preact/hooks';
import type { BookingGuestView } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { formatInstant } from '@lib/time';
import * as api from './api';
import { Booked, Summary } from './Booked';
import { explain } from './errors';
import { whenText } from './format';
import { Loading, LoadFailed } from './parts';
import { SlotPicker } from './SlotPicker';
import { guestZone, isZone } from './zones';

type Mode = { readonly name: 'view' } | { readonly name: 'move' } | { readonly name: 'moveTo'; readonly start: string } | { readonly name: 'cancel' };
type Tone = 'ok' | 'warn' | 'error';

const NOTICE_ICON: Readonly<Record<Tone, string>> = { ok: 'circle-check', warn: 'info', error: 'circle-alert' };

function Notice({ tone, children }: Readonly<{ tone: Tone; children: string }>) {
  return (
    <p class={`bk-message bk-message-${tone}`} role={tone === 'ok' ? 'status' : 'alert'}>
      <Icon name={NOTICE_ICON[tone]} size={18} />
      <span>{children}</span>
    </p>
  );
}

function endOf(start: string, minutes: number): string {
  return new Date(Date.parse(start) + minutes * 60_000).toISOString();
}

/** How the booking stands, with Reschedule and Cancel when they're allowed. */
function Overview({ view, zone, onMode }: Readonly<{ view: BookingGuestView; zone: string; onMode: (mode: Mode) => void }>) {
  if (view.state === 'cancelled' || view.state === 'declined' || view.state === 'expired') {
    const when = view.cancelledAt ? formatInstant(Date.parse(view.cancelledAt), { dateStyle: 'medium', timeStyle: 'short' }) : '';
    let text = t('public-booking.manage.expired');
    if (view.state === 'declined') text = t('public-booking.manage.declined', { host: view.host.name, when });
    if (view.state === 'cancelled') {
      text = view.cancelledBy === 'guest' ? t('public-booking.manage.cancelledByYou', { when }) : t('public-booking.manage.cancelledByHost', { host: view.host.name, when });
    }
    return (
      <>
        <Summary view={view} zone={zone} />
        <Notice tone="warn">{text}</Notice>
        <p>
          <a class="bk-link" href={view.page.url}>
            {t('public-booking.manage.bookAgain', { host: view.host.name })}
          </a>
        </p>
      </>
    );
  }
  return (
    <>
      <Booked view={view} zone={zone} heading={view.state === 'confirmed' ? t('public-booking.manage.yourBooking') : undefined} manageLink={false} />
      <div class="bk-actions">
        {view.canReschedule ? (
          <Button variant="secondary" icon="calendar-clock" onClick={() => onMode({ name: 'move' })}>
            {t('public-booking.manage.move')}
          </Button>
        ) : null}
        {view.canCancel ? (
          <Button variant="ghost" icon="x" onClick={() => onMode({ name: 'cancel' })}>
            {view.state === 'requested' ? t('public-booking.manage.withdraw') : t('public-booking.manage.cancel')}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function MoveTo({ view, start, zone, onMove, onBack }: Readonly<{ view: BookingGuestView; start: string; zone: string; onMove: () => Promise<void>; onBack: () => void }>) {
  return (
    <section class="bk-confirm-move" aria-labelledby="bk-move-title">
      <h2 id="bk-move-title" class="bk-step-title" tabIndex={-1}>
        {t('public-booking.manage.moveTitle')}
      </h2>
      <p>{t('public-booking.manage.from', { when: whenText(view.start, view.end, zone) })}</p>
      <p class="font-medium">{t('public-booking.manage.to', { when: whenText(start, endOf(start, view.durationMinutes), zone) })}</p>
      <div class="bk-actions">
        <Button variant="primary" icon="check" onClick={onMove}>
          {t('public-booking.manage.moveConfirm')}
        </Button>
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          {t('public-booking.manage.pickAnother')}
        </Button>
      </div>
    </section>
  );
}

function CancelForm({ view, zone, onCancel, onBack }: Readonly<{ view: BookingGuestView; zone: string; onCancel: (reason: string) => Promise<void>; onBack: () => void }>) {
  const [reason, setReason] = useState('');
  return (
    <section class="bk-confirm-move" aria-labelledby="bk-cancel-title">
      <h2 id="bk-cancel-title" class="bk-step-title" tabIndex={-1}>
        {view.state === 'requested' ? t('public-booking.manage.withdrawTitle') : t('public-booking.manage.cancelTitle')}
      </h2>
      <p>{whenText(view.start, view.end, zone)}</p>
      <TextArea label={t('public-booking.manage.reason')} hint={t('public-booking.manage.reasonHint', { host: view.host.name })} value={reason} onValue={setReason} rows={3} maxLength={500} />
      <div class="bk-actions">
        <Button variant="danger" icon="x" onClick={() => onCancel(reason.trim())}>
          {view.state === 'requested' ? t('public-booking.manage.withdraw') : t('public-booking.manage.cancelConfirm')}
        </Button>
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          {t('public-booking.manage.keep')}
        </Button>
      </div>
    </section>
  );
}

function useManaged(token: string): { view: BookingGuestView | null; setView: (view: BookingGuestView) => void; error: unknown; retry: () => void } {
  const [view, setView] = useState<BookingGuestView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api.getManaged(token).then(
      (reply) => {
        if (!live) return;
        setView(reply);
        document.title = t('public-booking.docTitleManage', { title: reply.title, host: reply.host.name });
      },
      (failure: unknown) => {
        if (live) setError(failure);
      },
    );
    return () => {
      live = false;
    };
  }, [token, attempt]);
  return { view, setView, error, retry: () => setAttempt((count) => count + 1) };
}

export function ManageView({ token }: Readonly<{ token: string }>) {
  const { view, setView, error, retry } = useManaged(token);
  const [mode, setMode] = useState<Mode>({ name: 'view' });
  const [chosenZone, setZone] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState<{ tone: Tone; text: string } | null>(null);

  if (error) return <LoadFailed error={error} onRetry={retry} />;
  if (!view) return <Loading />;
  const host = view.host.name;
  // The zone they booked in, unless they pick another.
  const zone = chosenZone ?? (isZone(view.timeZone) ? view.timeZone : guestZone());

  const move = async (start: string) => {
    try {
      setView(await api.reschedule(token, { start, timeZone: zone }));
      setMode({ name: 'view' });
      setNotice({ tone: 'ok', text: t('public-booking.manage.moved') });
    } catch (failure) {
      const problem = explain(failure, host);
      setNotice({ tone: problem.kind === 'taken' ? 'warn' : 'error', text: problem.message });
      if (problem.kind === 'taken') {
        setGeneration((count) => count + 1);
        setMode({ name: 'move' });
      }
      throw failure;
    }
  };

  const cancel = async (reason: string) => {
    try {
      setView(await api.cancel(token, reason ? { reason } : {}));
      setMode({ name: 'view' });
      setNotice({ tone: 'ok', text: t('public-booking.manage.cancelled', { host }) });
    } catch (failure) {
      setNotice({ tone: 'error', text: explain(failure, host).message });
      throw failure;
    }
  };

  const back = () => setMode({ name: 'view' });
  return (
    <div class="bk-card bk-manage">
      <header class="bk-intro">
        <p class="bk-host">{host}</p>
        <h1 class="bk-title">{t('public-booking.manage.title', { title: view.title })}</h1>
      </header>
      <div class="bk-main">
        {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
        {mode.name === 'view' ? <Overview view={view} zone={zone} onMode={setMode} /> : null}
        {mode.name === 'move' ? (
          <>
            <p class="bk-chosen-when">
              <Icon name="calendar-clock" size={16} />
              <span>{t('public-booking.manage.now', { when: whenText(view.start, view.end, zone) })}</span>
            </p>
            <SlotPicker
              zone={zone}
              onZone={setZone}
              load={(range) => api.getManageSlots(token, range)}
              horizonDays={null}
              generation={generation}
              selected={null}
              host={host}
              onPick={(start) => {
                setNotice(null);
                setMode({ name: 'moveTo', start });
              }}
            />
            <div class="bk-actions">
              <Button variant="ghost" icon="arrow-left" onClick={back}>
                {t('public-booking.manage.keep')}
              </Button>
            </div>
          </>
        ) : null}
        {mode.name === 'moveTo' ? <MoveTo view={view} start={mode.start} zone={zone} onMove={() => move(mode.start)} onBack={() => setMode({ name: 'move' })} /> : null}
        {mode.name === 'cancel' ? <CancelForm view={view} zone={zone} onCancel={cancel} onBack={back} /> : null}
      </div>
    </div>
  );
}
