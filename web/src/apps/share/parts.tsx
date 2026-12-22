// Small pieces the Share screens share: copying, labels for access and expiry,
// and the share's icon.
import type { MessageKey } from '@contracts/ui';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { t } from '@shell';
import type { Share } from './model';
import { accessOf, absoluteUrl, expiresAt, shareName } from './model';

/** Copy text, then say what was copied (or that copying isn't possible here). */
export async function copyText(text: string, done: MessageKey): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast({ message: t(done), tone: 'success' });
  } catch {
    toast({ message: t('share.copy.failed'), tone: 'error' });
  }
}

export const copyLink = (share: Pick<Share, 'url'>) => copyText(absoluteUrl(share.url), 'share.copy.link');
export const copyCode = (code: string) => copyText(code, 'share.copy.code');

export function formatWhen(ms: number): string {
  return formatInstant(ms, { dateStyle: 'medium', timeStyle: 'short' });
}

/** "Dec 19, 1:00 PM"; the year only when it isn't this one. */
export function formatShortWhen(ms: number): string {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear();
  return formatInstant(ms, sameYear ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

export function shareIcon(share: Pick<Share, 'kind' | 'paths'>): string {
  if (share.kind === 'tag') return 'tag';
  if (share.kind === 'dynamic' || shareName({ ...share, tag: '' }).files) return 'folder';
  return share.paths.length > 1 ? 'files' : 'file';
}

export function shareTitle(share: Pick<Share, 'kind' | 'tag' | 'paths'>): string {
  const label = shareName(share);
  if (share.kind === 'tag') return t('share.name.tag', { tag: label.name });
  if (!label.name) return t('share.name.empty');
  if (label.files) return t('share.name.folderFiles', { name: label.name, count: label.files });
  return label.more ? t('share.name.more', { name: label.name, count: label.more }) : label.name;
}

export function accessLabel(share: Pick<Share, 'hasCode' | 'viewers' | 'editors'>): string {
  const access = accessOf(share);
  const people = share.viewers.length + share.editors.filter((name) => !share.viewers.includes(name)).length;
  if (access === 'anyone') return t('share.access.anyoneShort');
  if (access === 'code') return people ? t('share.access.codePeopleShort', { count: people }) : t('share.access.codeShort');
  return t('share.access.peopleShort', { count: people });
}

export function expiryLabel(share: Pick<Share, 'expires'>, now = Date.now()): string {
  const at = expiresAt(share);
  if (at === null) return t('share.expiry.never');
  return at <= now ? t('share.expiry.expired', { when: formatWhen(at) }) : t('share.expiry.until', { when: formatWhen(at) });
}

export function errorText(error: unknown, fallback: MessageKey): string {
  const message = error instanceof Error ? error.message : '';
  // The old endpoints answer {"error": "<sentence>"}; show it when it reads as one.
  return message && /\s/.test(message) && !/^HTTP \d+$/.test(message) ? message : t(fallback);
}
