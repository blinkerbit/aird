// What the composer opens with, as it appears in the URL (?compose=…), so a
// half-written reply survives a reload and Back closes it.
export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft' | 'mailto' | 'editAsNew' | 'redirect';

export interface ComposeTarget {
  readonly mode: ComposeMode;
  readonly account: string | null;
  /** The message replied to, forwarded, or the draft continued. */
  readonly emailId: string | null;
  /** For mailto: the whole URI. */
  readonly mailto: string | null;
}

const MODES: readonly ComposeMode[] = ['reply', 'replyAll', 'forward', 'draft', 'editAsNew', 'redirect'];

export function composeValue(target: Omit<ComposeTarget, 'mailto'> & { mailto?: string | null }): string {
  if (target.mode === 'mailto') return target.mailto ?? 'mailto:';
  if (target.mode === 'new') return 'new';
  return `${target.mode}:${target.account ?? ''}:${target.emailId ?? ''}`;
}

export function readCompose(value: string | null): ComposeTarget | null {
  if (!value) return null;
  if (value.toLowerCase().startsWith('mailto:')) return { mode: 'mailto', account: null, emailId: null, mailto: value };
  if (value === 'new') return { mode: 'new', account: null, emailId: null, mailto: null };
  const [mode, account, emailId] = value.split(':');
  const known = MODES.find((item) => item === mode);
  if (!known || !account || !emailId) return { mode: 'new', account: null, emailId: null, mailto: null };
  return { mode: known, account, emailId, mailto: null };
}
