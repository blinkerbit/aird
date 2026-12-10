// What the composer opens with, as it appears in the URL (?compose=…), so a
// half-written reply survives a reload and Back closes it.
export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'attach' | 'draft' | 'mailto' | 'editAsNew' | 'redirect';

export interface ComposeTarget {
  readonly mode: ComposeMode;
  readonly account: string | null;
  /** The message replied to, forwarded, or the draft continued. */
  readonly emailId: string | null;
  /** Forwarding as attachments: every message forwarded (emailId is the first). */
  readonly emailIds: readonly string[];
  /** For mailto: the whole URI. */
  readonly mailto: string | null;
}

const MODES: readonly ComposeMode[] = ['reply', 'replyAll', 'forward', 'attach', 'draft', 'editAsNew', 'redirect'];

/** The ?compose= value. Forwarding as attachments takes several ids, joined with commas. */
export function composeValue(target: { readonly mode: ComposeMode; readonly account: string | null; readonly emailId: string | null; readonly emailIds?: readonly string[]; readonly mailto?: string | null }): string {
  if (target.mode === 'mailto') return target.mailto ?? 'mailto:';
  if (target.mode === 'new') return 'new';
  const ids = target.emailIds?.length ? target.emailIds.join(',') : (target.emailId ?? '');
  return `${target.mode}:${target.account ?? ''}:${ids}`;
}

/** ?compose= for continuing a saved draft. */
export const draftValue = (account: string, emailId: string): string => composeValue({ mode: 'draft', account, emailId });

const NEW: ComposeTarget = { mode: 'new', account: null, emailId: null, emailIds: [], mailto: null };

export function readCompose(value: string | null): ComposeTarget | null {
  if (!value) return null;
  if (value.toLowerCase().startsWith('mailto:')) return { ...NEW, mode: 'mailto', mailto: value };
  if (value === 'new') return NEW;
  const [mode, account, list = ''] = value.split(':');
  const known = MODES.find((item) => item === mode);
  const emailIds = list.split(',').filter(Boolean);
  if (!known || !account || !emailIds.length) return NEW;
  return { mode: known, account, emailId: emailIds[0] ?? null, emailIds: known === 'attach' ? emailIds : emailIds.slice(0, 1), mailto: null };
}

/**
 * Something shared to Aird from another app (the phone's share sheet, through
 * the web manifest's share_target: ?share_title=…&share_text=…&share_url=…),
 * as a mailto: draft; null when nothing was shared.
 */
export function sharedCompose(query: Readonly<Record<string, string>>): string | null {
  const title = (query.share_title ?? '').trim();
  const body = [query.share_text, query.share_url].map((part) => (part ?? '').trim()).filter(Boolean).join('\n\n');
  if (!title && !body) return null;
  const params = new URLSearchParams();
  if (title) params.set('subject', title);
  if (body) params.set('body', body);
  // URLSearchParams writes spaces as "+", which mailto: (RFC 6068) reads as a plus sign.
  return `mailto:?${params.toString().replace(/\+/g, '%20')}`;
}
