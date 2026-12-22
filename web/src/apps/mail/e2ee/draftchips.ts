// Reference chips in drafts saved to the mail server. A chip for an
// end-to-end item (a list, poll, chat or meeting sealed to its members)
// shows the title as opened on this device; saved as it is, the draft would
// hold that title readable on the server. So the saved draft keeps such a
// chip as its token and link only (`$$name` → its /r/ page), with no title,
// as the send does for a title it can't open (compose/refs.tsx). The title is
// opened again on the device when the draft is loaded (./chiptitles).
//
// A chip keeps its title only when this tab knows the item's title is stored
// readable; one it hasn't looked up yet is saved without it (and looked up,
// so the next save knows). People are never end to end. With the e2ee flag
// off, drafts are saved as before.
import { SIGNS, type RefKind, type RefToken } from '@contracts/refs';
import { isSealedText } from '@kit/ref';
import { refUrl } from '@lib/refs/mail';
import { tokenText } from '@lib/refs/parse';
import { ensureResolved, peekRefEntry } from '@lib/refs/resolve';
import { e2eeFlag } from './lib';

const CHIP = 'span[data-aird-ref]';

const isPerson = (kind: string): boolean => kind === 'person' || kind === 'contact';

/** The token a chip span stands for (null for a person, or a span that isn't one). */
export function chipToken(span: Element): RefToken | null {
  const raw = span.getAttribute('data-aird-ref') ?? '';
  const at = raw.indexOf(':');
  const kind = raw.slice(0, at);
  const name = raw.slice(at + 1);
  if (at < 1 || !name || !Object.hasOwn(SIGNS, kind) || isPerson(kind)) return null;
  return { kind: kind as RefKind, name };
}

/** Whether this tab knows the item's title is stored readable (then the chip may keep it). */
function readable(token: RefToken): boolean | null {
  const value = peekRefEntry(token).value;
  if (!value) return null;
  return value.state === 'ok' && value.title.trim() !== '' && !isSealedText(value.title);
}

/** The draft's HTML as saved: chips of end-to-end (or not yet known) items without their titles. */
export function draftHtml(html: string | null): string | null {
  if (!html?.includes('data-aird-ref') || !e2eeFlag()) return html;
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const unknown: RefToken[] = [];
  let changed = false;
  for (const span of doc.body.querySelectorAll(CHIP)) {
    const token = chipToken(span);
    if (!token) continue;
    const known = readable(token);
    if (known) continue;
    if (known === null) unknown.push(token);
    const link = doc.createElement('a');
    link.setAttribute('href', refUrl(token));
    link.textContent = tokenText(token);
    span.setAttribute('data-title', '');
    span.replaceChildren(link);
    changed = true;
  }
  if (unknown.length) {
    try {
      ensureResolved(unknown);
    } catch {
      // Not signed in to references yet: the next save asks again.
    }
  }
  return changed ? doc.body.innerHTML : html;
}
