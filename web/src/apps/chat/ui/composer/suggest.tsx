// The composer's suggestion popup: @people in groups, lists/polls/meetings
// after #, $$ or //, and file paths. The text area keeps focus; ↑/↓ move,
// Enter or Tab picks, Esc closes (and stops suggesting for that word).
import type { Signal } from '@preact/signals';
import type { IconName } from '@contracts/ui';
import { Icon } from '@kit/icons';

export interface SuggestOption {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly icon?: IconName;
  /** Avatar-like leading text (an emoji or initial). */
  readonly lead?: string;
}

export interface Suggestion {
  readonly kind: 'mention' | 'collab' | 'path';
  /** The word being completed: where it starts and ends in the text. */
  readonly start: number;
  readonly end: number;
  readonly word: string;
  readonly options: readonly SuggestOption[];
  readonly active: number;
  /** Shown when there are no options (still searching, or nothing found). */
  readonly note?: string;
}

/** The whitespace-separated word around the caret. */
export function wordAt(text: string, caret: number): { start: number; end: number; word: string } {
  let start = caret;
  while (start > 0 && !/\s/.test(text.charAt(start - 1))) start -= 1;
  let end = caret;
  while (end < text.length && !/\s/.test(text.charAt(end))) end += 1;
  return { start, end, word: text.slice(start, end) };
}

/** Replace [start, end) with the given text; gives the new text and caret. */
export function replaceWord(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const next = text.slice(0, start) + insert + text.slice(end);
  return { text: next, caret: start + insert.length };
}

export function moveActive(s: Suggestion, by: number): Suggestion {
  const count = s.options.length;
  if (!count) return s;
  return { ...s, active: (s.active + by + count) % count };
}

export function SuggestList({ id, suggestion, label, onPick }: Readonly<{ id: string; suggestion: Signal<Suggestion | null>; label: string; onPick: (index: number) => void }>) {
  const s = suggestion.value;
  if (!s) return null;
  return (
    <div class="chat-suggest" role="presentation">
      {s.options.length ? (
        <ul id={id} role="listbox" aria-label={label} class="chat-suggest-list">
          {s.options.map((option, index) => (
            <li
              key={option.id}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === s.active}
              class={`chat-suggest-item ${index === s.active ? 'chat-suggest-active' : ''}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(index)}
            >
              {option.lead ? <span class="chat-suggest-lead" aria-hidden="true">{option.lead}</span> : null}
              {option.icon ? <Icon name={option.icon} size={16} /> : null}
              <span class="chat-suggest-label">{option.label}</span>
              {option.hint ? <span class="chat-suggest-hint">{option.hint}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p class="chat-suggest-note" role="status">
          {s.note}
        </p>
      )}
    </div>
  );
}
