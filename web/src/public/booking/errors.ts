// What went wrong, in words a guest can act on (aird/next/booking/service.py
// lists the server's reasons).
import { isEngineError } from '@engine/guest';
import { t } from '@lib/i18n';

export type ProblemKind =
  /** The time went meanwhile: show the times again. */
  | 'taken'
  /** Too many tries or bookings: wait. */
  | 'limit'
  /** The link or hold is no longer good. */
  | 'gone'
  /** A field the guest can fix. */
  | 'field'
  | 'offline'
  | 'other';

export interface Problem {
  readonly kind: ProblemKind;
  /** Already translated. */
  readonly message: string;
  /** For 'field': which one ('email', 'answers.size'). */
  readonly field?: string;
}

/** "in about 5 minutes" from a wait in seconds. */
export function waitText(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) return t('public-booking.wait.moment');
  if (seconds < 90) return t('public-booking.wait.minute');
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 90) return t('public-booking.wait.minutes', { count: minutes });
  return t('public-booking.wait.hours', { count: Math.ceil(minutes / 60) });
}

const CONFLICTS: Readonly<Record<string, [ProblemKind, `public-booking.${string}`]>> = {
  slot_taken: ['taken', 'public-booking.error.slotTaken'],
  not_offered: ['taken', 'public-booking.error.notOffered'],
  day_full: ['taken', 'public-booking.error.dayFull'],
  changed: ['taken', 'public-booking.error.changed'],
  hold_expired: ['gone', 'public-booking.error.holdExpired'],
  not_holding: ['gone', 'public-booking.error.holdExpired'],
  cancelled: ['gone', 'public-booking.error.cancelled'],
  already_started: ['gone', 'public-booking.error.started'],
  not_active: ['gone', 'public-booking.error.notActive'],
  type_unavailable: ['gone', 'public-booking.error.typeGone'],
};

export function explain(error: unknown, host: string): Problem {
  if (!isEngineError(error)) return { kind: 'other', message: t('public-booking.error.generic') };
  const detail = error.message;
  switch (error.code) {
    case 'offline':
    case 'timeout':
      return { kind: 'offline', message: t('public-booking.error.offline') };
    case 'rate_limited':
      if (detail === 'open_booking_limit') return { kind: 'limit', message: t('public-booking.error.openLimit', { host }) };
      if (detail === 'reschedule_limit') return { kind: 'limit', message: t('public-booking.error.rescheduleLimit', { host }) };
      return { kind: 'limit', message: t('public-booking.error.tooMany', { wait: waitText(error.retryAfter) }) };
    case 'conflict': {
      const known = CONFLICTS[detail];
      return known ? { kind: known[0], message: t(known[1], { host }) } : { kind: 'taken', message: t('public-booking.error.slotTaken') };
    }
    case 'not_found':
      return { kind: 'gone', message: t('public-booking.error.notFound') };
    case 'forbidden':
    case 'xsrf_stale':
    case 'auth_expired':
      return { kind: 'other', message: t('public-booking.error.blocked') };
    case 'unavailable':
      if (detail === 'confirmation_email_not_sent') return { kind: 'other', message: t('public-booking.error.emailNotSent') };
      return { kind: 'other', message: t('public-booking.error.calendarDown', { host }) };
    case 'bad_request': {
      const at = detail.indexOf(':');
      const field = at > 0 ? detail.slice(0, at) : '';
      if (field) return { kind: 'field', field, message: t('public-booking.error.field') };
      return { kind: 'other', message: t('public-booking.error.generic') };
    }
    default:
      return { kind: 'other', message: t('public-booking.error.generic') };
  }
}
