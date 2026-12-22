// A plain-text event description as Aird shows it: references written out as
// links ("Budget (event) <https://…/r/event/…>", how the description is
// stored so other calendar apps can read it) become chips again, and
// ordinary links stay links. HTML descriptions (from Outlook and Google
// invites) go through the kit's RichText instead.
import { useMemo } from 'preact/hooks';
import { openedEntry, refRuns } from '@kit/ref';
import { refKey } from '@lib/refs/parse';
import { useResolved } from '@lib/refs/resolve';
import { linkify } from '../model/links';
import { descriptionTokens, unlinkRefs } from '../model/refs';

function linkRuns(text: string, key: string) {
  return linkify(text).map((part, index) =>
    part.href ? (
      <a key={`${key}-${index}`} class="link" href={part.href} target="_blank" rel="noopener noreferrer">
        {part.text}
      </a>
    ) : (
      <span key={`${key}-${index}`}>{part.text}</span>
    ),
  );
}

/** The description with chips for its references (titles as they are now) and its links clickable. */
export function PlainDescription({ text, class: className }: Readonly<{ text: string; class?: string }>) {
  const rough = useMemo(() => unlinkRefs(text), [text]);
  const tokens = useMemo(() => descriptionTokens(rough), [rough]);
  const entries = useResolved(tokens);
  // A sealed title (end to end) opens on this device first.
  const titles = entries.map((entry) => openedEntry(entry).value?.title ?? '');
  const titleKey = titles.join('\n');
  const shown = useMemo(() => {
    if (!tokens.length) return rough;
    const byKey = new Map(tokens.map((token, index) => [refKey(token), titles[index]]));
    return unlinkRefs(text, (token) => byKey.get(refKey(token)));
  }, [text, rough, titleKey]);
  return <p class={className}>{refRuns(shown, { plain: linkRuns })}</p>;
}
