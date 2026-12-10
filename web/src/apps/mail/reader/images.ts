// Remote images in messages: whether to show them (the setting, senders the
// person trusts, never in Junk), and their proxied addresses. The server signs
// each URL for this person; the frame may only load images from that proxy.
import { getEngine } from '@engine';
import type { MailImagesSigned } from '@contracts/wire.generated';
import { getSetting, setSetting } from '@shell';
import type { RemoteImages } from '../settings/defs';

const SIGN_BATCH = 200;
const signed = new Map<string, string | null>();

/** Proxy paths for remote image URLs (cached for the visit). */
export async function signImages(urls: readonly string[]): Promise<ReadonlyMap<string, string | null>> {
  const missing = [...new Set(urls)].filter((url) => !signed.has(url));
  for (let at = 0; at < missing.length; at += SIGN_BATCH) {
    const part = missing.slice(at, at + SIGN_BATCH);
    const answer = await getEngine().http.post<MailImagesSigned>('/api/mail/img/sign', { urls: part });
    for (const url of part) signed.set(url, answer.urls[url] ?? null);
  }
  return new Map(urls.map((url) => [url, signed.get(url) ?? null]));
}

function domainOf(address: string): string {
  return address.split('@')[1]?.toLowerCase() ?? '';
}

/** Senders (addresses or @domains) whose images always show. */
export function trustedSenders(): readonly string[] {
  return getSetting<readonly string[]>('mail.trusted_senders') ?? [];
}

export function isTrusted(address: string | undefined): boolean {
  if (!address) return false;
  const lower = address.toLowerCase();
  return trustedSenders().some((item) => item.toLowerCase() === lower || (item.startsWith('@') && item.slice(1).toLowerCase() === domainOf(lower)));
}

export function trustSender(entry: string): void {
  const list = trustedSenders();
  if (list.some((item) => item.toLowerCase() === entry.toLowerCase())) return;
  void setSetting('mail.trusted_senders', [...list, entry]);
}

export function remoteImagesChoice(): RemoteImages {
  return getSetting<RemoteImages>('mail.remote_images') ?? 'ask';
}

/**
 * Show remote images right away? Junk never does, nor anything with "Never
 * show" (trusted senders included); "Always show" does, and "Ask first" for
 * senders the person trusts.
 */
export function showImagesFor(sender: string | undefined, junk: boolean): boolean {
  if (junk) return false;
  const choice = remoteImagesChoice();
  if (choice === 'block') return false;
  if (choice === 'allow') return true;
  return isTrusted(sender);
}
