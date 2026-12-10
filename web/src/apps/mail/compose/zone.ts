// "Send when they're likely awake": the recipient's time zone, read from the
// Date of the last message they sent (its UTC offset), and the next morning
// there when it's night for them now.
import { getEngine } from '@engine';

/** Minutes east of UTC in a JMAP date ("…+05:30"); null for "Z", which says nothing about the sender. */
export function offsetOf(date: string | null | undefined): number | null {
  const match = /([+-])(\d{2}):?(\d{2})$/.exec(date ?? '');
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === '-' ? -minutes : minutes;
}

/** Hours they're taken to be up: 08:00 until 21:00 their time. */
const WAKE = 8;
const SLEEP = 21;

/** Their clock now, as hours and minutes. */
export function theirTime(offset: number, now = Date.now()): { readonly hour: number; readonly minute: number } {
  const local = new Date(now + offset * 60_000);
  return { hour: local.getUTCHours(), minute: local.getUTCMinutes() };
}

/** When it's next 08:30 for them, if it's night there now; null while they're likely up. */
export function nextMorning(offset: number, now = Date.now()): number | null {
  const local = new Date(now + offset * 60_000);
  const hour = local.getUTCHours();
  if (hour >= WAKE && hour < SLEEP) return null;
  const target = new Date(local);
  target.setUTCHours(WAKE, 30, 0, 0);
  if (hour >= SLEEP) target.setUTCDate(target.getUTCDate() + 1);
  return target.getTime() - offset * 60_000;
}

const known = new Map<string, Promise<number | null>>();

/** The UTC offset of the last message this address sent to the account (cached for the visit). */
export function recipientOffset(account: string, email: string): Promise<number | null> {
  const key = `${account}\n${email.toLowerCase()}`;
  let found = known.get(key);
  if (!found) {
    found = getEngine()
      .jmap([
        ['Email/query', { accountId: account, filter: { from: email }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 5 }],
        ['Email/get', { accountId: account, '#ids': { resultOf: 0, path: '/ids' }, properties: ['sentAt'] }],
      ])
      .then(([, got]) => {
        for (const item of (got?.list ?? []) as readonly { readonly sentAt?: string | null }[]) {
          const offset = offsetOf(item.sentAt);
          if (offset !== null) return offset;
        }
        return null;
      })
      .catch(() => null);
    known.set(key, found);
  }
  return found;
}
