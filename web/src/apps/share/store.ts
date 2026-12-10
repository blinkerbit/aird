// The Share screen's data: your shares, shares that name you, and what others
// sent you. Loaded once per visit and kept while the screen is open; changes
// made here update the lists in place.
import { signal } from '@preact/signals';
import type { ReceivedItem, ReceivedList, ShareLists } from './api';
import { listShares, loadReceived, loadReceivedMail } from './api';
import type { Share } from './model';

export const shares = signal<ShareLists | null>(null);
export const sharesError = signal<unknown>(null);
let sharesLoad: Promise<void> | null = null;

export function loadShares(force = false): Promise<void> {
  if (sharesLoad && !force) return sharesLoad;
  const load: Promise<void> = listShares()
    .then(
      (lists) => {
        shares.value = lists;
        sharesError.value = null;
      },
      (error: unknown) => {
        sharesError.value = error;
      },
    )
    .finally(() => {
      if (sharesLoad === load) sharesLoad = null;
    });
  sharesLoad = load;
  return load;
}

/** Put a changed or new share in the lists. */
export function putShare(share: Share): void {
  const now = shares.value ?? { mine: [], withMe: [] };
  const replace = (list: readonly Share[]) => list.map((item) => (item.id === share.id ? share : item));
  const known = now.mine.some((item) => item.id === share.id) || now.withMe.some((item) => item.id === share.id);
  shares.value = known ? { mine: replace(now.mine), withMe: replace(now.withMe) } : { ...now, mine: [share, ...now.mine] };
}

export function dropShare(id: string): void {
  const now = shares.value;
  if (!now) return;
  shares.value = { mine: now.mine.filter((item) => item.id !== id), withMe: now.withMe.filter((item) => item.id !== id) };
}

/** Newest first; shares by when they were made. */
export function newestShares(list: readonly Share[]): Share[] {
  return [...list].sort((a, b) => timeOf(b.created) - timeOf(a.created));
}

export function timeOf(when: string): number {
  if (!when) return 0;
  const iso = when.includes('T') ? when : when.replace(' ', 'T');
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : 0;
}

// ----------------------------------------------------------------------- received

export type MailState = 'idle' | 'loading' | 'done' | 'off' | 'failed';

export const received = signal<ReceivedList | null>(null);
export const receivedError = signal<unknown>(null);
export const mailState = signal<MailState>('idle');
let receivedLoad: Promise<void> | null = null;

/** The most items the list shows (the server's cap). */
export const RECEIVED_CAP = 400;

function sortItems(list: readonly ReceivedItem[]): ReceivedItem[] {
  return [...list].sort((a, b) => timeOf(b.when) - timeOf(a.when)).slice(0, RECEIVED_CAP);
}

export function loadReceivedAll(force = false): Promise<void> {
  if (receivedLoad && !force) return receivedLoad;
  receivedLoad = (async () => {
    try {
      const list = await loadReceived();
      received.value = { ...list, items: sortItems(list.items) };
      receivedError.value = null;
      if (list.mail === 'off') {
        mailState.value = 'off';
        return;
      }
      mailState.value = 'loading';
      try {
        const mailed = await loadReceivedMail();
        const now = received.value;
        const others = now.items.filter((item) => item.source !== 'mail');
        received.value = { ...now, items: sortItems([...others, ...mailed]) };
        mailState.value = 'done';
      } catch {
        mailState.value = 'failed';
      }
    } catch (error) {
      receivedError.value = error;
    } finally {
      receivedLoad = null;
    }
  })();
  return receivedLoad;
}

export function patchReceived(key: string, patch: Partial<ReceivedItem>): void {
  const now = received.value;
  if (!now) return;
  received.value = { ...now, items: now.items.map((item) => (item.key === key ? { ...item, ...patch } : item)) };
}

export function removeReceived(key: string): ReceivedItem | null {
  const now = received.value;
  const found = now?.items.find((item) => item.key === key) ?? null;
  if (now && found) received.value = { ...now, items: now.items.filter((item) => item.key !== key) };
  return found;
}

export function restoreReceived(item: ReceivedItem): void {
  const now = received.value;
  if (now && !now.items.some((one) => one.key === item.key)) received.value = { ...now, items: sortItems([...now.items, item]) };
}

/** Tests start from nothing. */
export function resetStore(): void {
  shares.value = null;
  sharesError.value = null;
  sharesLoad = null;
  received.value = null;
  receivedError.value = null;
  mailState.value = 'idle';
  receivedLoad = null;
}
