// References in any <textarea>: type a sign and pick from the suggestions
// under the caret, or use Ctrl/⌘+K (desktop) or the sign bar (phones) for the
// picker of every kind. The token goes into the text as its sign and short
// name ('$$groceries-nov7-ab12'), where the text is shown elsewhere it's a chip.
// The signs guide (ⓘ) is on the sign bar, and refs.openGuide for a button of your own.
//
//   const box = useRef<HTMLTextAreaElement>(null);
//   const refs = useRefInput(box, { place, onPicked: ({ token }) => … });
//   <TextArea ref={box} … labelAction={<RefGuideButton onOpen={refs.openGuide} />} />
//   {refs.ui}
//
// Typing rules (docs/references-plan.md "Edge cases → Typing"): Enter picks only
// once part of a name is typed or the arrows were used; Esc or "Keep as text"
// keeps what was typed; nothing shows while an input method is composing a word;
// Ctrl/⌘+Z after a pick gives back what was typed; the first Backspace after a
// reference selects it and the second deletes it. Dropping an Aird item (the
// shared drag format) or pasting an Aird link puts its token in.
import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { RefKind, RefOption, RefPlace, RefToken } from '@contracts/refs';
import { t } from '@lib/i18n';
import { nameFor, refKindOf } from '@lib/refs/api';
import { noteUse } from '@lib/refs/frecency';
import { refFromHref } from '@lib/refs/mail';
import { findTokens, tokenText, triggerAt, type RefTrigger } from '@lib/refs/parse';
import { mintName } from '@lib/refs/registry';
import { breakpoint } from '../layout/breakpoint';
import type { Anchor } from '../popover';
import { toast } from '../toast';
import { accessQuestions } from './access';
import { caretAnchor } from './caret';
import { RefGuide } from './guide';
import { RefPicker } from './picker';
import { SignBar } from './signbar';
import { useRefSuggest } from './suggest';

type Box = HTMLTextAreaElement | HTMLInputElement;

export interface PickedRef {
  readonly option: RefOption;
  readonly token: RefToken;
  /** What went into the text: the token and a space after it. */
  readonly text: string;
}

export interface RefInputOptions {
  /** Only these kinds here (default: every kind the person has). */
  readonly kinds?: readonly RefKind[];
  /** After each pick, once the token is in the text. */
  readonly onPicked?: (picked: PickedRef) => void;
  /** Where the text is seen; with it, a pick asks "Give people here access?" or "Let people here see it?". */
  readonly place?: RefPlace | null;
  /** The phone's sign bar (default on; it shows only on phones while the box has focus). */
  readonly signBar?: boolean;
  /** Ctrl/⌘+K opens the picker for every kind (default on). */
  readonly picker?: boolean;
  readonly disabled?: boolean;
}

export interface RefInput {
  /** The suggestions, picker and sign bar: render it next to the box (they draw in layers). */
  readonly ui: ComponentChildren;
  /** The suggestions are showing. */
  readonly open: boolean;
  /** The suggestions, the picker or the signs guide are open (they take focus from the box for a while). */
  readonly busy: boolean;
  readonly trigger: RefTrigger | null;
  openPicker(): void;
  /** The signs guide (ⓘ): what each sign points at; a sign pressed there is typed at the caret. */
  readonly openGuide: () => void;
  /** Put a sign at the caret (a word of its own), opening its suggestions. */
  insertSign(sign: string): void;
  /** Put a token at the caret. */
  insertToken(token: RefToken): void;
}

const ENTITIES_TYPE = 'application/x-aird-entities+json';
const LIST_REF_TYPE = 'application/x-aird-list-ref';

/** Replace [start, end) with text the way typing would, so Ctrl/⌘+Z gives back what was there. */
/** A pick the person (or a newer pick) called off: no "couldn't add" toast for it. */
export function isCancel(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

export function replaceRange(box: Box, start: number, end: number, text: string): boolean {
  box.focus({ preventScroll: true });
  box.setSelectionRange(start, end);
  let native = false;
  try {
    // insertText goes on the box's own undo stack; nothing else does.
    // eslint-disable-next-line sonarjs/deprecation -- the only way to keep the browser's undo
    native = typeof document.execCommand === 'function' && document.execCommand('insertText', false, text);
  } catch {
    native = false;
  }
  if (native && box.value.slice(start, start + text.length) === text) return true;
  box.setRangeText(text, start, end, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
  return false;
}

type Dropped = { kind?: unknown; id?: unknown; accountId?: unknown; title?: unknown };

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** One dragged entity's token (the registry mints its name), or null for kinds that have none. */
async function entityToken(item: Dropped): Promise<string | null> {
  const kind = refKindOf(text(item.kind));
  const id = text(item.id);
  if (!kind || !id) return null;
  const accountId = text(item.accountId);
  const named = await nameFor({ kind, id, ...(accountId ? { accountId } : {}), title: text(item.title) });
  return named.token;
}

/** The tokens for what a drag carries: a list (Lists' own drag type) or the shared entity refs. At most 20. */
export async function droppedTokens(data: DataTransfer | null): Promise<string[]> {
  if (!data) return [];
  const listRef = data.getData(LIST_REF_TYPE);
  const slug = listRef ? text((JSON.parse(listRef) as { slug?: unknown }).slug) : '';
  if (slug) return [tokenText({ kind: 'list', name: slug })];
  const entities = data.getData(ENTITIES_TYPE);
  if (!entities) return [];
  // DragPayload has `items`; Mail's drag says `refs`.
  const payload = JSON.parse(entities) as { items?: Dropped[]; refs?: Dropped[] };
  const tokens: string[] = [];
  for (const item of (payload.items ?? payload.refs ?? []).slice(0, 20)) {
    const token = await entityToken(item);
    if (token) tokens.push(token);
  }
  return tokens;
}

/** Ctrl/⌘+Z right after a pick, where the browser's own undo didn't record it: back to what was typed. */
function undoPick(event: KeyboardEvent, el: Box, last: { before: string; after: string; caret: number; native: boolean } | null): void {
  if (!last || last.native || el.value !== last.after) return;
  event.preventDefault();
  el.value = last.before;
  el.setSelectionRange(last.caret, last.caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** The first Backspace right after a reference selects it (the second deletes it). Returns whether it did. */
function selectTokenBefore(el: Box, known: ReadonlySet<string>): boolean {
  const at = el.selectionStart ?? 0;
  if (at !== el.selectionEnd) return false;
  const token = findTokens(el.value).find((found) => found.end === at && known.has(found.raw));
  if (!token) return false;
  el.setSelectionRange(token.start, token.end);
  return true;
}

function sameTrigger(a: RefTrigger | null, b: RefTrigger | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.query === b.query && a.start === b.start && a.end === b.end && a.sign === b.sign && a.list === b.list;
}

function readTrigger(box: Box, kinds: readonly RefKind[] | undefined): RefTrigger | null {
  const start = box.selectionStart ?? box.value.length;
  if (start !== (box.selectionEnd ?? start)) return null;
  const found = triggerAt(box.value, start);
  if (!found) return null;
  if (kinds && !kinds.includes(found.kind) && !(found.kind === 'person' && kinds.includes('contact'))) return null;
  return found;
}

function needsSpaceBefore(value: string, at: number): boolean {
  const before = value.charAt(at - 1);
  // The parser's word starts: whitespace or one of ( [ { " '.
  return at > 0 && !/[\s([{"']/.test(before);
}

function isMod(event: KeyboardEvent): boolean {
  return (event.ctrlKey || event.metaKey) && !event.altKey;
}

export function useRefInput(boxRef: RefObject<Box | null>, options: RefInputOptions = {}): RefInput {
  const [box, setBox] = useState<Box | null>(null);
  // The box may come later or change: follow whatever the ref holds after each render.
  useLayoutEffect(() => {
    if (boxRef.current !== box) setBox(boxRef.current);
  });
  const [trigger, setTrigger] = useState<RefTrigger | null>(null);
  const [composing, setComposing] = useState(false);
  const [focused, setFocused] = useState(false);
  const [picker, setPicker] = useState<{ anchor: Anchor; at: number } | null>(null);
  // The guide stays mounted while it closes, so it can hand back the sign it was given.
  const [guide, setGuide] = useState<'open' | 'closing' | null>(null);
  const phone = breakpoint().value === 'phone';
  const latest = useRef(options);
  latest.current = options;
  /** The last pick, to undo it where the browser's own undo can't. */
  const lastPick = useRef<{ before: string; after: string; caret: number; native: boolean } | null>(null);
  /** References already in the text (they were there when it got focus, or were picked): Backspace selects these first. */
  const known = useRef(new Set<string>());

  const read = () => {
    const el = boxRef.current;
    if (!el || latest.current.disabled) {
      setTrigger(null);
      return;
    }
    const next = readTrigger(el, latest.current.kinds);
    setTrigger((was) => (sameTrigger(was, next) ? was : next));
  };

  const anchor = useMemo(() => (box && trigger ? caretAnchor(box, trigger.start) : null), [box, trigger?.start]);

  const insertAt = (el: Box, at: number, text: string): void => {
    const before = el.value;
    const lead = needsSpaceBefore(before, at) ? ' ' : '';
    const after = before.charAt(at);
    const tail = after && /\s/.test(after) ? '' : ' ';
    replaceRange(el, at, at, lead + text + tail);
  };

  const remember = (token: RefToken) => known.current.add(tokenText(token));

  const pick = async (option: RefOption, trig: RefTrigger): Promise<void> => {
    const el = boxRef.current;
    if (!el) return;
    const word = el.value.slice(trig.start, trig.end);
    let name: string;
    try {
      name = await mintName(option);
    } catch (error) {
      if (!isCancel(error)) toast({ message: t('core.refs.pickFailed'), tone: 'error' });
      return;
    }
    const token: RefToken = { kind: option.kind, name };
    const text = tokenText(token);
    // The text may have moved on while the name came: find the word again.
    const now = readTrigger(el, latest.current.kinds);
    let range: { start: number; end: number } | null = null;
    if (now && now.start === trig.start) range = now;
    else if (el.value.slice(trig.start, trig.end) === word) range = trig;
    const before = el.value;
    let caret = range ? range.end : (el.selectionStart ?? before.length);
    let native: boolean;
    if (range) {
      const following = before.charAt(range.end);
      const insert = text + (following && /\s/.test(following) ? '' : ' ');
      native = replaceRange(el, range.start, range.end, insert);
      caret = range.end;
    } else {
      insertAt(el, caret, text);
      native = false;
    }
    remember(token);
    lastPick.current = { before, after: el.value, caret, native };
    noteUse(option, name);
    latest.current.onPicked?.({ option, token, text });
    void accessQuestions(latest.current.place, option, token);
  };

  const suggest = useRefSuggest({
    trigger: latest.current.disabled ? null : trigger,
    anchor,
    kinds: options.kinds,
    composing,
    onPick: pick,
  });

  const openPicker = () => {
    const el = boxRef.current;
    if (!el || latest.current.disabled || latest.current.picker === false) return;
    const at = el.selectionEnd ?? el.value.length;
    suggest.dismiss();
    setPicker({ anchor: caretAnchor(el, at), at });
  };

  const insertSign = (sign: string) => {
    const el = boxRef.current;
    if (!el || latest.current.disabled) return;
    const at = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? at;
    const lead = needsSpaceBefore(el.value, at) ? ' ' : '';
    replaceRange(el, at, end, lead + sign);
    read();
  };

  const openGuide = () => {
    suggest.dismiss();
    setGuide('open');
  };

  const insertToken = (token: RefToken) => {
    const el = boxRef.current;
    if (!el) return;
    remember(token);
    insertAt(el, el.selectionStart ?? el.value.length, tokenText(token));
  };

  const pickFromPicker = async (option: RefOption) => {
    const el = boxRef.current;
    const at = picker?.at ?? el?.value.length ?? 0;
    setPicker(null);
    if (!el) return;
    let name: string;
    try {
      name = await mintName(option);
    } catch (error) {
      if (!isCancel(error)) toast({ message: t('core.refs.pickFailed'), tone: 'error' });
      return;
    }
    const token: RefToken = { kind: option.kind, name };
    const before = el.value;
    insertAt(el, Math.min(at, el.value.length), tokenText(token));
    remember(token);
    lastPick.current = { before, after: el.value, caret: at, native: false };
    noteUse(option, name);
    latest.current.onPicked?.({ option, token, text: tokenText(token) });
    void accessQuestions(latest.current.place, option, token);
  };

  // What the box does: keys first (before the box's own handlers, so Enter
  // that picks never also sends), then typing, caret moves, focus, paste and drop.
  useEffect(() => {
    const el = box;
    if (!el) return;
    const doc = el.ownerDocument;
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== el || latest.current.disabled) return;
      if (event.isComposing || event.key === 'Process') return;
      const keys = suggestKeys.current;
      if (keys(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const key = isMod(event) && !event.shiftKey ? event.key.toLowerCase() : '';
      if (key === 'k' && latest.current.picker !== false) {
        event.preventDefault();
        event.stopPropagation();
        openPicker();
      } else if (key === 'z') {
        undoPick(event, el, lastPick.current);
        lastPick.current = null;
      } else if (event.key === 'Backspace' && !isMod(event) && !event.altKey && selectTokenBefore(el, known.current)) {
        event.preventDefault();
        setTrigger(null);
      }
    };
    const onInput = (event: Event) => {
      if ((event as InputEvent).isComposing) return;
      if (lastPick.current && el.value !== lastPick.current.after) lastPick.current = null;
      read();
    };
    const onCaret = () => read();
    const onSelection = () => {
      if (doc.activeElement === el) read();
    };
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = () => {
      clearTimeout(blurTimer);
      setFocused(true);
      known.current = new Set(findTokens(el.value).map((found) => found.raw));
    };
    const onBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        setFocused(false);
        setTrigger(null);
      }, 150);
    };
    const onCompositionStart = () => setComposing(true);
    const onCompositionEnd = () => {
      setComposing(false);
      read();
    };
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData('text/plain').trim() ?? '';
      // Only a whole web address (an Aird link) becomes a reference.
      if (!/^https?:\/\/\S+$/i.test(text) || latest.current.disabled) return;
      const link = refFromHref(text);
      if (!link) return;
      event.preventDefault();
      const at = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? at;
      if (link.token) {
        remember(link.token);
        replaceRange(el, at, end, `${tokenText(link.token)} `);
        return;
      }
      const entity = link.entity;
      if (!entity) return;
      void nameFor({ kind: entity.kind, id: entity.id, accountId: entity.accountId, title: '' }).then(
        (named) => {
          remember(named);
          replaceRange(el, Math.min(at, el.value.length), Math.min(end, el.value.length), `${named.token} `);
        },
        () => replaceRange(el, Math.min(at, el.value.length), Math.min(end, el.value.length), text),
      );
    };
    const carries = (event: DragEvent) => {
      const types = event.dataTransfer?.types ?? [];
      return [...types].some((type) => type === ENTITIES_TYPE || type === LIST_REF_TYPE);
    };
    const onDragOver = (event: DragEvent) => {
      if (carries(event) && !latest.current.disabled) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (!carries(event) || latest.current.disabled) return;
      event.preventDefault();
      void dropped(el, event.dataTransfer);
    };
    doc.addEventListener('keydown', onKey, true);
    doc.addEventListener('selectionchange', onSelection);
    el.addEventListener('input', onInput);
    el.addEventListener('click', onCaret);
    el.addEventListener('keyup', onCaret);
    el.addEventListener('focus', onFocus);
    el.addEventListener('blur', onBlur);
    el.addEventListener('compositionstart', onCompositionStart);
    el.addEventListener('compositionend', onCompositionEnd);
    el.addEventListener('paste', onPaste as EventListener);
    el.addEventListener('dragover', onDragOver as EventListener);
    el.addEventListener('drop', onDrop as EventListener);
    if (doc.activeElement === el) onFocus();
    return () => {
      clearTimeout(blurTimer);
      doc.removeEventListener('keydown', onKey, true);
      doc.removeEventListener('selectionchange', onSelection);
      el.removeEventListener('input', onInput);
      el.removeEventListener('click', onCaret);
      el.removeEventListener('keyup', onCaret);
      el.removeEventListener('focus', onFocus);
      el.removeEventListener('blur', onBlur);
      el.removeEventListener('compositionstart', onCompositionStart);
      el.removeEventListener('compositionend', onCompositionEnd);
      el.removeEventListener('paste', onPaste as EventListener);
      el.removeEventListener('dragover', onDragOver as EventListener);
      el.removeEventListener('drop', onDrop as EventListener);
    };
  }, [box]);

  /** Items dropped from elsewhere in Aird: their tokens at the caret. */
  const dropped = async (el: Box, data: DataTransfer | null): Promise<void> => {
    let tokens: string[] = [];
    try {
      tokens = await droppedTokens(data);
    } catch {
      toast({ message: t('core.refs.pickFailed'), tone: 'error' });
    }
    if (!tokens.length) return;
    for (const token of tokens) known.current.add(token);
    insertAt(el, el.selectionStart ?? el.value.length, tokens.join(' '));
  };

  // The key handler above is bound once; it reads the current suggestions through this.
  const suggestKeys = useRef(suggest.onKey);
  suggestKeys.current = suggest.onKey;

  // The box tells screen readers about the list (before paint, with the list).
  useLayoutEffect(() => {
    const el = box;
    if (!el) return;
    el.setAttribute('aria-autocomplete', 'list');
    // aria-expanded belongs to a combobox; a text box (a <textarea>, or an
    // <input> without that role) may not carry it (axe: aria-allowed-attr).
    if (el.getAttribute('role') === 'combobox') el.setAttribute('aria-expanded', String(suggest.open));
    else el.removeAttribute('aria-expanded');
    if (suggest.open) el.setAttribute('aria-controls', suggest.listId);
    else el.removeAttribute('aria-controls');
    if (suggest.activeId) el.setAttribute('aria-activedescendant', suggest.activeId);
    else el.removeAttribute('aria-activedescendant');
  }, [box, suggest.open, suggest.activeId, suggest.listId]);

  const signBar = phone && focused && options.signBar !== false && !options.disabled;
  const ui = (
    <>
      {suggest.ui}
      {options.picker === false ? null : (
        <RefPicker
          open={!!picker}
          anchor={picker?.anchor ?? null}
          kinds={options.kinds}
          onPick={pickFromPicker}
          onClose={() => {
            setPicker(null);
            boxRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
      <SignBar open={signBar && !picker && guide === null} kinds={options.kinds} onSign={(sign) => insertSign(sign)} onPicker={openPicker} onGuide={openGuide} />
      {guide ? (
        <RefGuide
          open={guide === 'open'}
          kinds={options.kinds}
          place={options.place?.kind ?? null}
          picker={options.picker !== false}
          signBar={options.signBar !== false}
          onClose={() => setGuide('closing')}
          onClosed={() => setGuide(null)}
          onSign={options.disabled ? undefined : (sign) => insertSign(sign)}
        />
      ) : null}
    </>
  );
  return { ui, open: suggest.open, busy: suggest.open || picker !== null || guide !== null, trigger, openPicker, openGuide, insertSign, insertToken };
}
