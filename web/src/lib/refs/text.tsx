// Text with references shown as chips. The chip itself is the kit's RefChip
// (lib may not import the kit, so the kit registers it here when '@kit/ref'
// loads). Import RefText and refRuns from '@kit/ref', which re-exports these
// with the chip in place:
//
//   <RefText text={line.text} />                       // lists, polls: plain text with chips
//   refRuns(text, { keyBase, plain: (run, key) => myRuns(run, key) })   // inside your own rich text
//   <RefText text={line.text} plain />                 // guests: the text, no chips or peeks
import { signal } from '@preact/signals';
import type { ComponentChildren, ComponentType } from 'preact';
import { Fragment, h } from 'preact';
import { useMemo } from 'preact/hooks';
import { findTokens, MAX_REFS, splitRefs, unescapeSigns, type RefMatch } from './parse';

export interface RefChipSlotProps {
  readonly token: RefMatch;
}

const chip = signal<ComponentType<RefChipSlotProps> | null>(null);

/** The kit hands over its chip (kit/ref does this on load). */
export function setRefChipComponent(component: ComponentType<RefChipSlotProps> | null): void {
  chip.value = component;
}

export interface RefRunOptions {
  /** Prefix for the keys of the nodes made, unique within the parent. */
  readonly keyBase?: string;
  /** At most this many chips (default MAX_REFS); further tokens stay text. */
  readonly max?: number;
  /** How a plain run shows (your own links or mentions); default: as text. */
  readonly plain?: (text: string, key: string) => ComponentChildren;
  /** How a token shows; default: the registered chip. */
  readonly chip?: (token: RefMatch, key: string) => ComponentChildren;
}

/** The text as nodes: plain runs and chips, in order. */
export function refRuns(text: string, options: RefRunOptions = {}): ComponentChildren[] {
  const base = options.keyBase ?? '';
  const Chip = chip.value;
  return splitRefs(text, options.max ?? MAX_REFS).map((part, at) => {
    const key = `${base}ref${at}`;
    let inner: ComponentChildren;
    if (typeof part === 'string') inner = options.plain ? options.plain(part, key) : part;
    else if (options.chip) inner = options.chip(part, key);
    else inner = Chip ? h(Chip, { token: part }) : part.raw;
    return h(Fragment, { key }, inner);
  });
}

/** The tokens in a text, kept while the text is the same. */
export function useRefTokens(text: string): readonly RefMatch[] {
  return useMemo(() => findTokens(text), [text]);
}

export interface RefTextProps {
  readonly text: string;
  readonly class?: string;
  /** No chips or peeks (guest pages, previews): the text as written, escapes dropped. */
  readonly plain?: boolean;
}

export function RefText({ text, class: className, plain = false }: RefTextProps) {
  const nodes = useMemo(() => (plain ? [unescapeSigns(text)] : null), [text, plain]);
  return h('span', { class: className }, nodes ?? refRuns(text));
}
