// Text typed and not sent yet: a comment on a file or folder (with the ticket
// it is about), a comment on a merge request, an edit of a comment. Kept for
// as long as the app is loaded, so switching tabs, folders or entries, or a
// token change reading things again, never loses it. While the GitLab page is
// open with unsent text, the shell holds automatic reloads back
// (registerBusy in GitlabPage).
import { useState } from 'preact/hooks';

export interface Draft {
  readonly text: string;
  /** The ticket picked for it ('' none); null: not picked, the newest one applies. */
  readonly issue: string | null;
}

const EMPTY: Draft = { text: '', issue: null };
const drafts = new Map<string, Draft>();

export function readDraft(key: string): Draft {
  return drafts.get(key) ?? EMPTY;
}

export function keepDraft(key: string, draft: Draft): void {
  if (draft.text || draft.issue !== null) drafts.set(key, draft);
  else drafts.delete(key);
}

export function hasDraft(key: string): boolean {
  return drafts.has(key);
}

/** Sent, cancelled, or what it was for is gone. */
export function dropDraft(key: string): void {
  drafts.delete(key);
}

/** Some text is waiting to be sent. */
export function anyDraft(): boolean {
  for (const draft of drafts.values()) {
    if (draft.text.trim()) return true;
  }
  return false;
}

/** Tests only. */
export function forgetDrafts(): void {
  drafts.clear();
}

/**
 * useState for the draft kept under `key` (a component keyed by what it
 * edits: the key doesn't change while it is mounted). `change` merges.
 */
export function useDraft(key: string, start: Draft = EMPTY): readonly [Draft, (change: Partial<Draft>) => void] {
  const [draft, setDraft] = useState<Draft>(() => drafts.get(key) ?? start);
  const change = (patch: Partial<Draft>) => {
    const next = { ...(drafts.get(key) ?? draft), ...patch };
    keepDraft(key, next);
    setDraft(next);
  };
  return [draft, change];
}
