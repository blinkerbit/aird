// A saved draft's chips get their titles back on this device (./draftchips
// saves end-to-end ones without). Each chip without a title is looked up, a
// sealed title is opened here, and the chip reads as before ("$$ Groceries").
// One this device can't open stays as its token. Waits a few seconds at most
// for this device's keys, so a locked device still opens the draft quickly.
import { SIGNS, type ResolvedRef } from '@contracts/refs';
import { LOCKED, openTitle } from '@kit/ref';
import { resolveNow } from '@lib/refs/resolve';
import { chipToken } from './draftchips';

/** How long a draft waits for its chips' titles to open. */
const OPEN_WAIT_MS = 3_000;

function opened(item: ResolvedRef | undefined): Promise<string> {
  if (!item || item.state !== 'ok') return Promise.resolve('');
  const wait = new Promise<string>((done) => setTimeout(() => done(''), OPEN_WAIT_MS));
  return Promise.race([openTitle(item), wait]).then((title) => (title === LOCKED ? '' : title.trim()));
}

/** The draft's HTML with each title-less chip's title opened (as it was when no chip needs one). */
export async function openChipTitles(html: string): Promise<string> {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const spans = [...doc.body.querySelectorAll('span[data-aird-ref]')].filter((span) => !span.getAttribute('data-title') && chipToken(span));
  if (!spans.length) return html;
  const tokens = spans.map((span) => chipToken(span)!);
  let found: readonly ResolvedRef[];
  try {
    found = await resolveNow(tokens);
  } catch {
    // Offline: the chips read as their tokens until the draft is opened again.
    return html;
  }
  const titles = await Promise.all(tokens.map((_token, index) => opened(found[index])));
  let changed = false;
  spans.forEach((span, index) => {
    const title = titles[index];
    if (!title) return;
    span.setAttribute('data-title', title);
    span.textContent = `${SIGNS[tokens[index]!.kind]} ${title}`;
    changed = true;
  });
  return changed ? doc.body.innerHTML : html;
}
