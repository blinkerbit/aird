// Keyboard shortcuts, written once on the action:
//
//   'e'          one key
//   '#', '?'     a symbol, however the keyboard makes it (Shift is implied)
//   'shift+3'    a key with modifiers: mod, ctrl, alt, shift, meta
//   'mod+enter'  mod is Cmd on Apple keyboards and Ctrl elsewhere
//   'g i'        one key, then another
//
// Single keys never fire while typing in a field; chords with mod, ctrl, alt
// or meta (and Escape) do.

export interface Stroke {
  /** Normalised key: 'e', '#', 'enter', 'escape', 'up', 'space', '3', … */
  readonly key: string;
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
}

/** One way to trigger: a sequence of strokes. */
export type Sequence = readonly Stroke[];

const NAMES: Readonly<Record<string, string>> = {
  ' ': 'space',
  spacebar: 'space',
  arrowup: 'up',
  arrowdown: 'down',
  arrowleft: 'left',
  arrowright: 'right',
  esc: 'escape',
  del: 'delete',
  return: 'enter',
  plus: '+',
};

export function normaliseKey(key: string): string {
  const lower = key.toLowerCase();
  return NAMES[lower] ?? lower;
}

export function isApple(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform;
  return /mac|iphone|ipad|ipod/i.test(platform || navigator.userAgent);
}

function parseStroke(text: string): Stroke {
  // 'shift++' and '+' name the plus key.
  const parts = text === '+' ? ['+'] : text.replace(/\+\+$/, '+plus').split('+');
  const key = normaliseKey(parts.pop() ?? '');
  const has = (name: string) => parts.some((part) => part.toLowerCase() === name);
  return { key, mod: has('mod'), ctrl: has('ctrl'), alt: has('alt') || has('option'), shift: has('shift'), meta: has('meta') || has('cmd') };
}

export function parseShortcut(shortcut: string | readonly string[] | undefined): Sequence[] {
  if (!shortcut) return [];
  const all = typeof shortcut === 'string' ? [shortcut] : shortcut;
  return all.map((one) => one.trim().split(/\s+/).filter(Boolean).map(parseStroke));
}

const isSymbol = (key: string) => key.length === 1 && !/[\p{L}\p{N}]/u.test(key);

export function strokeMatches(stroke: Stroke, event: KeyboardEvent, apple = isApple()): boolean {
  const ctrl = stroke.ctrl || (stroke.mod && !apple);
  const meta = stroke.meta || (stroke.mod && apple);
  if (event.ctrlKey !== ctrl || event.metaKey !== meta || event.altKey !== stroke.alt) return false;
  const key = normaliseKey(event.key);
  if (stroke.shift) {
    if (!event.shiftKey) return false;
    // shift+3 means the 3 key, whatever symbol this layout puts on it.
    if (/^\d$/.test(stroke.key)) return event.code === `Digit${stroke.key}`;
    return key === stroke.key;
  }
  if (event.shiftKey && !isSymbol(stroke.key)) return false;
  return key === stroke.key;
}

const LABELS: Readonly<Record<string, string>> = {
  enter: '↵',
  escape: 'Esc',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  space: 'Space',
  delete: 'Del',
  backspace: '⌫',
  tab: 'Tab',
};

function strokeLabel(stroke: Stroke, apple: boolean): string {
  const modifiers: [boolean, string, string][] = [
    [stroke.ctrl || (stroke.mod && !apple), '⌃', 'Ctrl'],
    [stroke.alt, '⌥', 'Alt'],
    [stroke.shift, '⇧', 'Shift'],
    [stroke.meta || (stroke.mod && apple), '⌘', 'Meta'],
  ];
  const parts = modifiers.filter(([on]) => on).map(([, mac, other]) => (apple ? mac : other));
  parts.push(LABELS[stroke.key] ?? (stroke.key.length === 1 ? stroke.key.toUpperCase() : stroke.key));
  return parts.join(apple ? '' : '+');
}

/** Labels to show, one per stroke of the first sequence: ['⌘K'], ['G', 'I']. */
export function shortcutLabels(shortcut: string | readonly string[] | undefined, apple = isApple()): string[] {
  const [first] = parseShortcut(shortcut);
  return first ? first.map((stroke) => strokeLabel(stroke, apple)) : [];
}

/** Whether the event comes from somewhere text is typed. */
export function isTyping(event: Event): boolean {
  const target = event.composedPath?.()[0] ?? event.target;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(target.type);
  return false;
}

/** A stroke that may fire while typing: a chord with mod, ctrl, alt or meta, or Escape. */
export function firesWhileTyping(stroke: Stroke): boolean {
  return stroke.mod || stroke.ctrl || stroke.alt || stroke.meta || stroke.key === 'escape';
}
