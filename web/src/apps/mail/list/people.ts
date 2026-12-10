// People the person knows, for the list: contact photos for the senders'
// pictures, and the addresses behind the Inbox's People section (contacts and
// people they have written to). Contacts come through the JMAP gateway, once
// per session (again after ten minutes); a photo stored as a blob loads only
// when a row shows that sender.
import { signal } from '@preact/signals';
import { CAPABILITIES, getEngine } from '@engine';
import { getSetting } from '@shell';

type Args = Readonly<Record<string, unknown>>;

/** Address books read at most (own first, then shared ones). */
const MAX_BOOKS = 5;
/** Contacts read per address book. */
const MAX_CARDS = 1000;
const FRESH_MS = 10 * 60_000;

interface BlobPhoto {
  readonly account: string;
  readonly blobId: string;
  readonly type: string;
}

/** Contacts' addresses, lower case. */
export const contactAddresses = signal<readonly string[]>([]);
/** Photo URLs by address (data: URLs from the card, or blob: URLs once loaded). */
const photoUrls = signal<ReadonlyMap<string, string>>(new Map());
const blobPhotos = new Map<string, BlobPhoto>();
const fetching = new Set<string>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

function cardEmails(card: Args): string[] {
  const emails = card.emails;
  if (!emails || typeof emails !== 'object') return [];
  return Object.values(emails as Args)
    .map((entry) => (entry && typeof entry === 'object' ? (entry as Args).address : null))
    .filter((address): address is string => typeof address === 'string' && address.includes('@'))
    .map((address) => address.trim().toLowerCase());
}

type Photo = { readonly url: string } | { readonly blobId: string; readonly type: string };

/** A photo before a logo; other kinds of media aren't pictures of the sender. */
const RANK: Readonly<Record<string, number>> = { photo: 0, logo: 1 };

/**
 * The card's picture: a photo before a logo. Only pictures inside the card
 * (data: URLs or blobs): a link elsewhere would tell that server who looks.
 */
export function cardPhoto(card: Args): Photo | null {
  const media = card.media;
  if (!media || typeof media !== 'object') return null;
  const entries = Object.values(media as Args).filter((entry): entry is Args => !!entry && typeof entry === 'object');
  const rank = (entry: Args) => RANK[String(entry.kind)] ?? 2;
  for (const entry of [...entries].sort((a, b) => rank(a) - rank(b))) {
    if (rank(entry) > 1) continue;
    const type = typeof entry.mediaType === 'string' ? entry.mediaType : 'image/jpeg';
    if (typeof entry.uri === 'string' && /^data:image\/(?:png|jpe?g|gif|webp|avif);/i.test(entry.uri)) return { url: entry.uri };
    if (typeof entry.blobId === 'string' && entry.blobId) return { blobId: entry.blobId, type: type.startsWith('image/') ? type : 'image/jpeg' };
  }
  return null;
}

async function readContacts(): Promise<void> {
  const engine = getEngine();
  const session = await engine.jmapSession();
  const primary = session.primaryAccounts[CAPABILITIES.contacts];
  const books = Object.entries(session.accounts)
    .filter(([, account]) => CAPABILITIES.contacts in account.accountCapabilities)
    .map(([id]) => id)
    .sort((a, b) => Number(b === primary) - Number(a === primary))
    .slice(0, MAX_BOOKS);
  if (!books.length) return;
  const answers = await engine.jmap(
    books.flatMap((accountId, index) => [
      ['ContactCard/query', { accountId, limit: MAX_CARDS }] as const,
      ['ContactCard/get', { accountId, '#ids': { resultOf: index * 2, path: '/ids' }, properties: ['emails', 'media'] }] as const,
    ]),
  );
  const addresses = new Set<string>();
  const urls = new Map<string, string>();
  books.forEach((accountId, index) => {
    const list = answers[index * 2 + 1]?.list;
    if (!Array.isArray(list)) return;
    for (const card of list as Args[]) {
      const emails = cardEmails(card);
      const photo = cardPhoto(card);
      for (const email of emails) {
        addresses.add(email);
        if (!photo || urls.has(email) || blobPhotos.has(email)) continue;
        if ('url' in photo) urls.set(email, photo.url);
        else blobPhotos.set(email, { account: accountId, blobId: photo.blobId, type: photo.type });
      }
    }
  });
  contactAddresses.value = [...addresses];
  photoUrls.value = new Map([...photoUrls.value, ...urls]);
}

/** Read the person's contacts (at most every ten minutes). Contacts that can't be read leave pictures as initials. */
export function loadPeople(force = false): Promise<void> {
  if (loading) return loading;
  if (!force && loadedAt && Date.now() - loadedAt < FRESH_MS) return Promise.resolve();
  loading = readContacts()
    .catch(() => undefined)
    .finally(() => {
      loadedAt = Date.now();
      loading = null;
    });
  return loading;
}

/** A contact's photo for an address, if there is one (a stored photo starts loading the first time it's asked for). */
export function photoFor(address: string | null | undefined): string | undefined {
  if (!address) return undefined;
  const key = address.toLowerCase();
  const known = photoUrls.value.get(key);
  if (known) return known;
  const blob = blobPhotos.get(key);
  if (blob && !fetching.has(key)) {
    fetching.add(key);
    getEngine()
      .download(blob.account, blob.blobId, 'photo', blob.type)
      .then(
        (data) => {
          const url = URL.createObjectURL(data.type.startsWith('image/') ? data : new Blob([data], { type: blob.type }));
          photoUrls.value = new Map(photoUrls.value).set(key, url);
        },
        () => undefined,
      );
  }
  return undefined;
}

interface Recipient {
  readonly email?: string;
}

/** Addresses of people the person knows: those they have written to first, then their contacts (lower case, once each). */
export function knownPeople(): string[] {
  const recent = (getSetting<readonly Recipient[]>('mail.recent_recipients') ?? []).map((item) => (item.email ?? '').trim().toLowerCase()).filter((email) => email.includes('@'));
  return [...new Set([...recent, ...contactAddresses.value])];
}

/** For tests: forget what was read. */
export function resetPeople(): void {
  contactAddresses.value = [];
  photoUrls.value = new Map();
  blobPhotos.clear();
  fetching.clear();
  loadedAt = 0;
  loading = null;
}
