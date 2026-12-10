// Where a composer opens. The mail.compose_window setting says: beside the
// list ('docked'), filling the screen ('full'), or in a window of its own
// ('window'). Every place that opens a composer goes through openComposer, so
// the setting applies everywhere; inside a popped-out window the composer
// opens right there. Drafts put aside with Minimise wait in a "continue" bar.
import { signal } from '@preact/signals';
import { toast } from '@kit/toast';
import { readStored, writeStored } from '@lib/storage';
import { getSetting, navigate, t } from '@shell';
import { draftValue } from './compose-route';
import { mailView } from './context';
import { go, routeUrl, type MailRoute } from './route';

export type ComposeWindow = 'docked' | 'full' | 'window';

/** A draft put aside, waiting in the bar at the bottom of Mail. */
export interface MinimisedDraft {
  readonly account: string;
  readonly id: string;
  readonly subject: string;
  /** Who it's to, for the bar. */
  readonly to: string;
}

const STORED = 'mail.minimised';
const MAX_MINIMISED = 6;

const isDraft = (item: unknown): item is MinimisedDraft => !!item && typeof item === 'object' && typeof (item as MinimisedDraft).account === 'string' && typeof (item as MinimisedDraft).id === 'string';

function stored(): readonly MinimisedDraft[] {
  try {
    const list = readStored<unknown>(STORED);
    return Array.isArray(list) ? list.filter(isDraft) : [];
  } catch {
    return [];
  }
}

/** The drafts put aside, oldest first (kept in this browser). */
export const minimised = signal<readonly MinimisedDraft[]>(stored());

function keep(list: readonly MinimisedDraft[]): void {
  minimised.value = list;
  writeStored(STORED, list);
}

const same = (item: MinimisedDraft, account: string, id: string) => item.account === account && item.id === id;

export function minimise(draft: MinimisedDraft): void {
  keep([...minimised.value.filter((item) => !same(item, draft.account, draft.id)), draft].slice(-MAX_MINIMISED));
}

export function unminimise(account: string, id: string): void {
  if (minimised.value.some((item) => same(item, account, id))) keep(minimised.value.filter((item) => !same(item, account, id)));
}

/** What a popped-out window that has finished says before it closes. */
export const soloOutcome = signal<'sent' | 'scheduled' | 'saved' | 'discarded' | null>(null);

const FEATURES = { compose: 'popup,width=760,height=800', reader: 'popup,width=980,height=840' } as const;

/** Open a page of Mail in a window of its own; false (with a message) when the browser blocked it. */
export function popOut(url: string, name: string, kind: keyof typeof FEATURES): boolean {
  let opened: Window | null = null;
  try {
    opened = globalThis.open(url, name, FEATURES[kind]);
  } catch {
    opened = null;
  }
  if (!opened) {
    toast({ message: t('mail.window.blocked'), tone: 'error' });
    return false;
  }
  opened.focus();
  return true;
}

/** A window name per draft or message, so opening it twice brings the same window forward. */
export const windowName = (kind: string, id: string): string => `aird-mail-${kind}-${id.replace(/[^\w-]/g, '_').slice(0, 80)}`;

/** Open a message in a window of its own. */
export function popOutMessage(account: string, emailId: string): boolean {
  return popOut(routeUrl({ account, email: emailId, solo: true }), windowName('read', `${account}-${emailId}`), 'reader');
}

/** Open the composer with ?compose=value, the way the setting asks. */
export function openComposer(value: string, from?: MailRoute | null): void {
  const route = from ?? mailView.peek()?.route ?? null;
  if (value.startsWith('draft:')) {
    const [, account = '', id = ''] = value.split(':');
    unminimise(account, id);
  }
  if (route?.solo) {
    go(route, { compose: value });
    return;
  }
  const how = getSetting<ComposeWindow>('mail.compose_window');
  // Each new message gets a window of its own; a reply or draft opened again brings its window forward.
  const name = windowName('compose', value === 'new' || value.startsWith('mailto:') ? crypto.randomUUID() : value);
  if (how === 'window' && popOut(routeUrl({ account: route?.account ?? null, compose: value, solo: true }), name, 'compose')) return;
  const patch: Partial<MailRoute> = { compose: value, ...(how === 'full' ? { reader: 'full' as const } : {}) };
  if (route) go(route, patch);
  else navigate(routeUrl(patch));
}

/** Continue a saved draft in a composer. */
export function openDraft(account: string, id: string, from?: MailRoute | null): void {
  openComposer(draftValue(account, id), from);
}
