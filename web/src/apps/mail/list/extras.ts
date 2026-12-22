// More about the rows on screen than a list asks for: the sender check (the
// shield on the picture), importance headers, who it @mentions (the @ mark),
// attachment names (the chips) and
// the message's blob (dragging it out as .eml). Like threads.ts, it loads once
// scrolling settles and lets go of rows scrolled away; the engine merges these
// into the records rows already read, so rows re-render as they arrive.
import { useEffect, useRef } from 'preact/hooks';
import { getEngine, type LiveWatch } from '@engine';
import { whereOf, type Email, type EmailBodyPart } from '../data/types';
import { likelyInline } from '../reader/attachments-data';
import { looksForged, importance } from '../reader/headers';

/** What every row on screen gets. */
export const EXTRA_PROPS = ['blobId', 'header:Authentication-Results:asText:all', 'header:Importance:asText', 'header:X-Priority:asText', 'header:X-Aird-Mentions:asAddresses'] as const;
/** What rows with attachments also get. */
export const ATTACHMENT_PROPS = ['attachments'] as const;

const SETTLE_MS = 200;

function readEmail(account: string, id: string): Email | null | undefined {
  return getEngine().record<Email>(whereOf(account, 'Email'), id).peek();
}

/** Visible "account\nid" keys by account. */
function byAccount(visible: readonly string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const key of visible) {
    const at = key.indexOf('\n');
    if (at < 0) continue;
    const account = key.slice(0, at);
    out.set(account, [...(out.get(account) ?? []), key.slice(at + 1)]);
  }
  return out;
}

/** Keep the extras of the rows on screen loaded (`visible` is "account\nid" keys). */
export function useRowExtras(visible: readonly string[], enabled = true): void {
  const held = useRef<LiveWatch[]>([]);
  const key = enabled ? visible.join('|') : '';
  useEffect(() => {
    if (!key) return undefined;
    const timer = setTimeout(() => {
      const engine = getEngine();
      const next: LiveWatch[] = [];
      for (const [account, ids] of byAccount(visible)) {
        const where = whereOf(account, 'Email');
        next.push(engine.watch(where, ids, EXTRA_PROPS));
        const withFiles = ids.filter((id) => readEmail(account, id)?.hasAttachment);
        if (withFiles.length) next.push(engine.watch(where, withFiles, ATTACHMENT_PROPS));
      }
      const old = held.current;
      held.current = next;
      old.forEach((watch) => watch.close());
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [key]);
  useEffect(() => () => held.current.forEach((watch) => watch.close()), []);
}

/** The sender check failed (DMARC, or both SPF and DKIM): the picture gets a shield. Unknown until loaded. */
export function senderFailed(email: Email): boolean {
  const record = email as unknown as Record<string, unknown>;
  if (record['header:Authentication-Results:asText:all'] === undefined) return false;
  return looksForged(email);
}

/** Marked high priority by its sender (Importance or X-Priority). */
export function highPriority(email: Email): boolean {
  return importance(email) === 'high';
}

/** Files to show as chips: real attachments, not images the body shows inline. */
export function attachmentChips(email: Email): EmailBodyPart[] {
  return (email.attachments ?? []).filter((part) => !!part.blobId && !likelyInline(part));
}
