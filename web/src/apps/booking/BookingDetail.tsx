// One booking: when, who, where, their answers, the calendar event, and
// cancelling it with a reason the guest is sent. A request (approve first)
// waits for Approve or Decline instead.
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { BookingHostView } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Dialog } from '@kit/dialog';
import { TextArea } from '@kit/field';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { t } from '@shell';
import * as api from './api';
import { LOCATION_ICON, LOCATION_LABEL, STATE_LABEL, STATE_TONE, whenLabel } from './format';
import { DetailHeader } from './parts';
import { putBooking } from './store';
import { deviceZone } from './zones';

/** Whether the host may still cancel it. */
export function canCancel(booking: BookingHostView, now = Date.now()): boolean {
  return (booking.state === 'confirmed' || booking.state === 'unconfirmed' || booking.state === 'holding') && Date.parse(booking.end) > now;
}

/** Whether it is a request the host can still approve or decline (until it starts). */
export function canAnswer(booking: BookingHostView, now = Date.now()): boolean {
  return booking.state === 'requested' && Date.parse(booking.start) > now;
}

/** What a refused approve or decline means to the host. */
export function answerProblem(error: unknown): `booking.${string}` {
  const detail = api.problemOf(error);
  if (detail === 'already_started') return 'booking.detail.answerTooLate';
  if (detail === 'not_requested' || detail === 'changed') return 'booking.detail.answerChanged';
  if (detail === 'host_calendar_unavailable') return 'booking.detail.approveCalendar';
  return 'booking.detail.answerFailed';
}

function Row({ icon, label, children }: Readonly<{ icon: string; label: string; children: ComponentChildren }>) {
  return (
    <div class="booking-fact">
      <dt>
        <Icon name={icon} size={16} />
        <span>{label}</span>
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

const STAMP = { dateStyle: 'medium', timeStyle: 'short' } as const;

function StatusNote({ booking }: Readonly<{ booking: BookingHostView }>) {
  if (booking.state === 'unconfirmed') {
    return (
      <p class="booking-note" role="note">
        <Icon name="mail" size={16} />
        <span>{t('booking.detail.waiting')}</span>
      </p>
    );
  }
  if (booking.state === 'requested') {
    return (
      <p class="booking-note booking-note-request" role="note">
        <Icon name="clock" size={16} />
        <span>{t('booking.detail.requested', { name: booking.guest.name })}</span>
      </p>
    );
  }
  if (booking.state !== 'cancelled' && booking.state !== 'declined') return null;
  let who = booking.cancelledBy === 'guest' ? t('booking.detail.cancelledByGuest') : t('booking.detail.cancelledByYou');
  if (booking.state === 'declined') who = t('booking.detail.declinedByYou');
  const why = booking.cancelReason ? ` ${t('booking.detail.reason', { reason: booking.cancelReason })}` : '';
  return (
    <p class="booking-note" role="note">
      <Icon name="ban" size={16} />
      <span>
        {who}
        {why}
      </span>
    </p>
  );
}

function WhereFact({ booking }: Readonly<{ booking: BookingHostView }>) {
  const { kind, detail } = booking.location;
  const joinUrl = booking.state === 'cancelled' ? undefined : (booking.meet?.url ?? booking.location.url);
  return (
    <Row icon={LOCATION_ICON[kind]} label={t('booking.detail.where')}>
      <span class="block">{t(LOCATION_LABEL[kind])}</span>
      {detail ? <span class="block whitespace-pre-line">{detail}</span> : null}
      {kind === 'phone' && !detail ? <span class="block text-sm text-fg-muted">{t('booking.detail.youCall')}</span> : null}
      {joinUrl ? (
        <a class="btn btn-sm btn-primary kit-btn mt-1" href={joinUrl} target="_blank" rel="noopener">
          <Icon name="video" size={16} />
          {t('booking.detail.join')}
          <span class="sr-only">{t('booking.newTab')}</span>
        </a>
      ) : null}
    </Row>
  );
}

function AnswersFact({ booking }: Readonly<{ booking: BookingHostView }>) {
  if (!booking.answers.length) return null;
  return (
    <Row icon="message" label={t('booking.detail.answers')}>
      <dl class="booking-answers">
        {booking.answers.map((answer) => (
          <div key={answer.id}>
            <dt class="text-sm text-fg-muted">{answer.label}</dt>
            <dd class="whitespace-pre-line">{answer.value || '—'}</dd>
          </div>
        ))}
      </dl>
    </Row>
  );
}

function HistoryFacts({ booking }: Readonly<{ booking: BookingHostView }>) {
  const moved = booking.rescheduleCount === 1 ? t('booking.detail.movedOnce') : t('booking.detail.moved', { count: booking.rescheduleCount });
  return (
    <>
      {booking.eventId ? (
        <Row icon="calendar-days" label={t('booking.detail.event')}>
          <a class="booking-link" href={`/calendar?event=${encodeURIComponent(booking.eventId)}`}>
            {t('booking.detail.openEvent')}
          </a>
        </Row>
      ) : null}
      <Row icon="history" label={t('booking.detail.history')}>
        <span class="block text-sm">{t('booking.detail.booked', { when: formatInstant(Date.parse(booking.createdAt), STAMP) })}</span>
        {booking.rescheduleCount ? <span class="block text-sm">{moved}</span> : null}
        {booking.cancelledAt ? (
          <span class="block text-sm">
            {t(booking.state === 'declined' ? 'booking.detail.declinedAt' : 'booking.detail.cancelledAt', { when: formatInstant(Date.parse(booking.cancelledAt), STAMP) })}
          </span>
        ) : null}
      </Row>
    </>
  );
}

export function BookingDetail({ booking, back, online }: Readonly<{ booking: BookingHostView; back: string; online: boolean }>) {
  const [cancelling, setCancelling] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const here = deviceZone();
  const guestZone = booking.guest.timeZone;

  const cancel = async () => {
    try {
      const reply = await api.cancelBooking(booking.id, reason.trim() ? { reason: reason.trim() } : {});
      putBooking(reply);
      setCancelling(false);
      setReason('');
      toast({ message: t('booking.detail.cancelled', { name: booking.guest.name }), tone: 'success' });
    } catch (error) {
      toast({ message: t('booking.detail.cancelFailed'), tone: 'error' });
      throw error;
    }
  };

  const approve = async () => {
    try {
      putBooking(await api.approveBooking(booking.id));
      toast({ message: t('booking.detail.approved', { name: booking.guest.name }), tone: 'success' });
    } catch (error) {
      toast({ message: t(answerProblem(error)), tone: 'error' });
      throw error;
    }
  };

  const decline = async () => {
    try {
      putBooking(await api.declineBooking(booking.id, reason.trim() ? { reason: reason.trim() } : {}));
      setDeclining(false);
      setReason('');
      toast({ message: t('booking.detail.declined', { name: booking.guest.name }), tone: 'success' });
    } catch (error) {
      toast({ message: t(answerProblem(error)), tone: 'error' });
      throw error;
    }
  };

  return (
    <article class="booking-detail" aria-labelledby={`booking-${booking.id}-title`}>
      <DetailHeader
        title={<span id={`booking-${booking.id}-title`}>{t('booking.detail.title', { title: booking.title, name: booking.guest.name })}</span>}
        sub={whenLabel(booking.start, booking.end, here)}
        back={back}
        actions={<span class={`booking-chip ${STATE_TONE[booking.state]}`}>{t(STATE_LABEL[booking.state])}</span>}
      />
      <StatusNote booking={booking} />

      <dl class="booking-facts">
        <Row icon="calendar-clock" label={t('booking.detail.when')}>
          <span>{whenLabel(booking.start, booking.end, here)}</span>
          {guestZone && guestZone !== here ? <span class="block text-sm text-fg-muted">{t('booking.detail.guestTime', { time: whenLabel(booking.start, booking.end, guestZone) })}</span> : null}
        </Row>
        <Row icon="user" label={t('booking.detail.guest')}>
          <span class="block">{booking.guest.name}</span>
          <a class="booking-link" href={`mailto:${booking.guest.email}`}>
            {booking.guest.email}
          </a>
          {booking.guest.phone ? (
            <a class="booking-link block" href={`tel:${booking.guest.phone}`}>
              {booking.guest.phone}
            </a>
          ) : null}
        </Row>
        <WhereFact booking={booking} />
        <Row icon="list-checks" label={t('booking.detail.type')}>
          <span class="block">{booking.type.title}</span>
          <span class="block text-sm text-fg-muted">{booking.page.title}</span>
        </Row>
        <AnswersFact booking={booking} />
        <HistoryFacts booking={booking} />
      </dl>

      {canAnswer(booking) ? (
        <div class="booking-savebar booking-answer" role="group" aria-label={t('booking.detail.answerLabel')}>
          <Button variant="primary" icon="check" disabled={!online} onClick={approve}>
            {t('booking.detail.approve')}
          </Button>
          <Button variant="secondary" icon="x" disabled={!online} onClick={() => setDeclining(true)}>
            {t('booking.detail.decline')}
          </Button>
        </div>
      ) : null}

      {canCancel(booking) ? (
        <div class="booking-savebar">
          <Button variant="danger" icon="ban" disabled={!online} onClick={() => setCancelling(true)}>
            {t('booking.detail.cancel')}
          </Button>
        </div>
      ) : null}

      <Dialog
        open={cancelling}
        onClose={() => setCancelling(false)}
        title={t('booking.detail.cancelTitle', { name: booking.guest.name })}
        description={t('booking.detail.cancelBody')}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCancelling(false)}>
              {t('booking.detail.keep')}
            </Button>
            <Button variant="danger" icon="ban" disabled={!online} onClick={cancel}>
              {t('booking.detail.cancelConfirm')}
            </Button>
          </>
        }
      >
        <TextArea label={t('booking.detail.reasonLabel')} hint={t('booking.detail.reasonHint')} value={reason} onValue={setReason} rows={3} maxLength={500} />
      </Dialog>

      <Dialog
        open={declining}
        onClose={() => setDeclining(false)}
        title={t('booking.detail.declineTitle', { name: booking.guest.name })}
        description={t('booking.detail.declineBody')}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeclining(false)}>
              {t('booking.detail.keepRequest')}
            </Button>
            <Button variant="danger" icon="x" disabled={!online} onClick={decline}>
              {t('booking.detail.declineConfirm')}
            </Button>
          </>
        }
      >
        <TextArea label={t('booking.detail.reasonLabel')} hint={t('booking.detail.reasonHint')} value={reason} onValue={setReason} rows={3} maxLength={500} />
      </Dialog>
    </article>
  );
}
