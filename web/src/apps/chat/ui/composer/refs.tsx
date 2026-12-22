// References in the chat box (docs/references-plan.md): type a sign and pick
// from the suggestions under the caret, use Ctrl/⌘+K for the picker of every
// kind, or the sign bar on phones. The token goes into the text as its sign
// and name ('$$groceries', '@lakshmi'); the bubble shows it as a chip.
//
// '@' lists the people in this chat first, then '@everyone' (groups), then
// anyone else found; '@@' lists your groups. Every other sign uses the kit's
// suggestions (each section's search). The same typing rules everywhere:
// Enter or Tab picks only once part of a name is typed or the arrows were used
// (a message that is just '@' or '//' sends as text); Esc or "Keep as text"
// keeps what was typed; nothing shows while an input method is composing, or
// in code. After a pick the access questions are asked for the chat's people;
// their answers are kept and acted on when the message is sent.
import type { ComponentChildren } from 'preact';
import type { VirtualElement } from '@floating-ui/dom';
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import type { RefAccessAnswer, RefKind, RefOption, RefToken } from '@contracts/refs';
import { breakpoint } from '@kit/layout';
import { moveActive, optionId, type OptionSection } from '@kit/options';
import { accessQuestions, isCancel, RefGuide, RefPicker, RefSuggestList, SignBar, useRefSearch, useRefSuggest } from '@kit/ref';
import { toast } from '@kit/toast';
import { searchGroups, type RefGroup } from '@lib/refs/api';
import { noteUse } from '@lib/refs/frecency';
import { refKey, tokenText, triggerAt, type RefTrigger } from '@lib/refs/parse';
import { mintName } from '@lib/refs/registry';
import { t } from '@shell';
import { chatPlace } from '../../data/access';
import { me } from '../../data/store';
import type { Conversation, Member } from '../../data/types';
import { EVERYONE } from '../../data/uses';
import type { ChatEditor } from './editor';

const LIMIT = 8;
const GROUP_DEBOUNCE_MS = 120;
/** Kinds a chat can always refer to; lists, polls and meetings only with their sections. */
const ALWAYS: readonly RefKind[] = ['person', 'contact', 'group', 'tag', 'mail', 'event', 'file'];
/** No question for these: nobody needs access to see a name. */
const NO_QUESTION = new Set<RefKind>(['person', 'contact', 'group', 'tag']);

/** What may be referred to in this chat. Secure Chat rooms (no conversation) have no references. */
export function chatRefKinds(convId: string | null, plugins: Readonly<Record<string, boolean | undefined>>): RefKind[] {
  if (!convId) return [];
  const kinds = [...ALWAYS];
  if (plugins['lists']) kinds.push('list', 'line');
  if (plugins['polls']) kinds.push('poll');
  if (plugins['meet']) kinds.push('meet');
  return kinds;
}

interface Typed {
  readonly trigger: RefTrigger;
  /** Editor position of the block's first character. */
  readonly base: number;
}

function sameTyped(a: Typed | null, b: Typed | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const x = a.trigger;
  const y = b.trigger;
  return a.base === b.base && x.kind === y.kind && x.query === y.query && x.start === y.start && x.end === y.end && x.sign === y.sign && x.list === y.list;
}

/** What is being typed at the caret, if it's a reference this chat allows. Never inside code. */
export function readTyped(editor: ChatEditor | null, kinds: readonly RefKind[]): Typed | null {
  const at = editor?.caretText() ?? null;
  if (!at || at.inCode || !kinds.length) return null;
  const trigger = triggerAt(at.text, at.caret);
  if (!trigger || !kinds.includes(trigger.kind)) return null;
  return { trigger, base: at.base };
}

function memberOption(member: Member): RefOption {
  const title = member.display_name || member.username;
  return { kind: 'person', id: member.username, name: member.username, title, subtitle: `@${member.username}`, avatar: { username: member.username } };
}

function everyoneOption(count: number): RefOption {
  return { kind: 'person', id: EVERYONE, name: EVERYONE, title: t('chat.refs.everyone'), subtitle: t('chat.refs.everyoneHint', { count }), icon: 'users' };
}

function groupOption(group: RefGroup): RefOption | null {
  const name = group.token.replace(/^@@/, '');
  if (!name) return null;
  return { kind: 'group', id: group.id, name, title: group.name, subtitle: t('chat.refs.groupMembers', { count: group.members }), icon: 'users' };
}

/** The chat's people who match what's typed (not me), best first: name starts, then contains. */
export function matchMembers(members: readonly Member[], query: string, mine: string): Member[] {
  const needle = query.toLowerCase();
  const scored = members
    .filter((member) => member.username !== mine)
    .map((member) => {
      const user = member.username.toLowerCase();
      const name = (member.display_name ?? '').toLowerCase();
      if (!needle) return { member, score: 1 };
      if (user.startsWith(needle) || name.startsWith(needle) || name.split(/\s+/).some((word) => word.startsWith(needle))) return { member, score: 2 };
      return user.includes(needle) || name.includes(needle) ? { member, score: 1 } : { member, score: 0 };
    })
    .filter((entry) => entry.score > 0);
  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.member).slice(0, LIMIT);
}

/** '@' sections: the chat's people (and @everyone in a group), then anyone else the search found. */
function peopleSections(members: readonly Member[], query: string, mine: string, group: boolean, found: readonly RefOption[]): OptionSection<RefOption>[] {
  const here = matchMembers(members, query, mine).map(memberOption);
  const accepted = members.filter((member) => member.accepted !== 0 && member.username !== mine).length;
  if (group && EVERYONE.startsWith(query.toLowerCase())) here.push(everyoneOption(accepted));
  const inChat = new Set(members.map((member) => member.username.toLowerCase()));
  const others = found.filter((option) => !(option.kind === 'person' && inChat.has((option.name ?? option.id).toLowerCase()))).slice(0, LIMIT);
  const out: OptionSection<RefOption>[] = [];
  if (here.length) out.push({ key: 'here', heading: others.length ? t('chat.refs.inChat') : null, items: here });
  if (others.length) out.push({ key: 'others', heading: here.length ? t('chat.refs.others') : null, items: others });
  return out;
}

/** What a screen reader hears: the active row once the arrows are used, else how many there are. */
function spokenFor(open: boolean, arrowed: boolean, active: RefOption | undefined, count: number): string {
  if (!open) return '';
  if (arrowed && active) return active.title;
  return count ? t('chat.refs.count', { count }) : '';
}

/** The groups you're in that match, for '@@' (GET /api/refs/groups). */
function useGroups(query: string, enabled: boolean): { readonly options: readonly RefOption[]; readonly busy: boolean; readonly failed: boolean } {
  const [state, setState] = useState<{ key: string; options: readonly RefOption[]; busy: boolean; failed: boolean }>({ key: '', options: [], busy: false, failed: false });
  const key = enabled ? query : '';
  useEffect(() => {
    if (!enabled) return undefined;
    const abort = new AbortController();
    setState((was) => ({ ...was, key, busy: true, failed: false }));
    const timer = setTimeout(
      () => {
        searchGroups(query, abort.signal).then(
          (groups) => {
            if (abort.signal.aborted) return;
            const options = groups.map(groupOption).filter((option): option is RefOption => option !== null).slice(0, LIMIT);
            setState({ key, options, busy: false, failed: false });
          },
          () => {
            if (!abort.signal.aborted) setState({ key, options: [], busy: false, failed: true });
          },
        );
      },
      query ? GROUP_DEBOUNCE_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [key, enabled]);
  if (!enabled) return { options: [], busy: false, failed: false };
  return state.key === key ? state : { options: [], busy: true, failed: false };
}

interface PeopleOptions {
  readonly typed: Typed | null;
  readonly anchor: VirtualElement | null;
  readonly composing: boolean;
  readonly members: readonly Member[];
  readonly group: boolean;
  readonly onPick: (option: RefOption, trigger: RefTrigger) => void | Promise<void>;
}

interface Controller {
  readonly open: boolean;
  readonly listId: string;
  readonly activeId: string | undefined;
  readonly ui: ComponentChildren;
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly dismiss: () => void;
}

/**
 * '@' and '@@': the chat's own people and groups first. The same keys and
 * rules as the kit's suggestions (useRefSuggest), drawn with its list.
 */
function usePeopleSuggest({ typed, anchor, composing, members, group, onPick }: PeopleOptions): Controller {
  const trigger = typed && (typed.trigger.kind === 'person' || typed.trigger.kind === 'group') ? typed.trigger : null;
  const listId = useId();
  const word = trigger ? `${typed?.base ?? 0}:${trigger.start}:${trigger.kind}` : '';
  const [dismissed, setDismissed] = useState<string | null>(null);
  // The active row and whether the arrows were used, per word. Kept in a ref
  // and reset as the word changes, during render: keys can come faster than
  // renders and effects (ArrowDown then Enter), and they read these.
  const [, redraw] = useState(0);
  const now = useRef({ word: '', active: 0, arrowed: false });
  if (now.current.word !== word) now.current = { word, active: 0, arrowed: false };
  const setActive = (value: number): void => {
    now.current.active = value;
    redraw((n) => n + 1);
  };
  const setArrowed = (on: boolean): void => {
    now.current.arrowed = on;
    redraw((n) => n + 1);
  };
  const [picking, setPicking] = useState(false);
  const [closedOutside, setClosedOutside] = useState<string | null>(null);
  const query = trigger?.query ?? '';
  const enabled = !!trigger && !composing && dismissed !== word;
  const people = trigger?.kind === 'person';
  const found = useRefSearch(people ? ['person', 'contact'] : [], query, enabled && people && query !== '');
  const groups = useGroups(query, enabled && trigger?.kind === 'group');
  const mine = me.value;

  const sections = useMemo((): OptionSection<RefOption>[] => {
    if (!enabled) return [];
    if (people) return peopleSections(members, query, mine, group, found.options);
    return groups.options.length ? [{ key: 'groups', heading: null, items: groups.options }] : [];
  }, [enabled, people, query, members, group, mine, found.options, groups.options]);
  const options = sections.flatMap((section) => section.items);
  const count = options.length;
  // Fewer rows than before: back to the first.
  if (now.current.active >= count) now.current.active = 0;
  const active = now.current.active;
  const arrowed = now.current.arrowed;

  useEffect(() => {
    setClosedOutside(null);
    if (!trigger) setDismissed(null);
  }, [word]);

  const search = people ? { busy: found.busy && query !== '', failed: found.failed && !count } : groups;
  const open = enabled && closedOutside !== `${word}:${query}` && (count > 0 || query !== '');
  const armed = (): boolean => query !== '' || now.current.arrowed;
  const latest = useRef({ trigger, onPick });
  latest.current = { trigger, onPick };

  const pick = (option: RefOption) => {
    const now = latest.current.trigger;
    if (!now || picking) return;
    setPicking(true);
    void Promise.resolve(latest.current.onPick(option, now)).finally(() => {
      setPicking(false);
      setDismissed(word);
    });
  };
  const dismiss = () => {
    if (latest.current.trigger) setDismissed(word);
  };
  const onKey = (event: KeyboardEvent): boolean => {
    if (!open || event.isComposing || composing || event.altKey || event.ctrlKey || event.metaKey) return false;
    const moved = moveActive(event.key, now.current.active, count);
    if (moved !== null) {
      setActive(moved);
      setArrowed(true);
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      const option = options[now.current.active];
      if (!armed() || !option) return false;
      pick(option);
      return true;
    }
    if (event.key === 'Escape') {
      dismiss();
      return true;
    }
    return false;
  };
  const activeOption = open ? options[active] : undefined;
  const spoken = spokenFor(open, arrowed, activeOption, count);
  const ui = (
    <>
      <span class="sr-only" aria-live="polite">
        {spoken}
      </span>
      <RefSuggestList
        id={listId}
        anchor={anchor}
        open={open}
        sections={sections}
        active={active}
        query={query}
        busy={search.busy}
        failed={search.failed}
        picking={picking}
        onActive={setActive}
        onPick={pick}
        onKeepText={dismiss}
        onClose={() => setClosedOutside(`${word}:${query}`)}
      />
    </>
  );
  return { open, listId, activeId: activeOption ? optionId(listId, active) : undefined, ui, onKey, dismiss };
}

export interface ChatRefsOptions {
  readonly editor: { readonly current: ChatEditor | null };
  readonly convId: string | null;
  /** The conversation, for its people (a group also offers @everyone). */
  readonly conversation: Conversation | null;
  readonly kinds: readonly RefKind[];
}

export interface ChatRefs {
  /** The suggestions, picker and sign bar (they draw in layers). */
  readonly ui: ComponentChildren;
  /** Suggestions are showing. */
  readonly open: boolean;
  /** A reference is being typed at the caret (file path suggestions stay out of its way). */
  readonly typing: boolean;
  /** The listbox and its active option, for the editor's aria attributes. */
  readonly listId: string;
  readonly activeId: string | undefined;
  /** Read the caret again (the editor's text or selection changed). */
  refresh(): void;
  /** A key in the editor; true when it was used. */
  onKey(event: KeyboardEvent): boolean;
  close(): void;
  openPicker(): void;
  /** The signs guide (ⓘ): what each sign points at. */
  openGuide(): void;
  /** The editor got or lost focus (the phone's sign bar shows while it has it). */
  focused(on: boolean): void;
  /** The access answers given for this message so far, by refKey; then forgets them. */
  takeAnswers(): ReadonlyMap<string, RefAccessAnswer>;
  /** Forget the answers (the message was dropped). */
  clearAnswers(): void;
}

function caretAnchor(editor: { readonly current: ChatEditor | null }, pos: () => number): VirtualElement {
  return {
    getBoundingClientRect: () => {
      const ed = editor.current;
      const rect = ed?.rectAt(pos()) ?? null;
      if (rect) return rect;
      const box = ed?.dom.getBoundingClientRect();
      return box ?? new DOMRect();
    },
    ...(editor.current ? { contextElement: editor.current.dom } : {}),
  };
}

export function useChatRefs({ editor, convId, conversation, kinds }: ChatRefsOptions): ChatRefs {
  const [typed, setTyped] = useState<Typed | null>(null);
  const [composing, setComposing] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const [picker, setPicker] = useState<{ anchor: VirtualElement; at: number } | null>(null);
  // The guide stays mounted while it closes, so it can hand back the sign it was given.
  const [guide, setGuide] = useState<'open' | 'closing' | null>(null);
  const answers = useRef(new Map<string, RefAccessAnswer>());
  const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(blurTimer.current), []);
  const kindsRef = useRef(kinds);
  kindsRef.current = kinds;
  const phone = breakpoint().value === 'phone';
  const members = conversation?.members ?? [];
  const group = conversation?.kind === 'group';

  // An input method composing a word: nothing shows until the word is done.
  const dom = editor.current?.dom ?? null;
  useEffect(() => {
    if (!dom) return undefined;
    const start = () => setComposing(true);
    const end = () => {
      setComposing(false);
      setTyped(readTyped(editor.current, kindsRef.current));
    };
    dom.addEventListener('compositionstart', start);
    dom.addEventListener('compositionend', end);
    return () => {
      dom.removeEventListener('compositionstart', start);
      dom.removeEventListener('compositionend', end);
    };
  }, [dom]);

  const anchor = useMemo(() => (typed ? caretAnchor(editor, () => typed.base + typed.trigger.start) : null), [typed?.base, typed?.trigger.start, dom]);

  const place = useMemo(
    () =>
      convId
        ? chatPlace(convId, (answer) => {
            answers.current.set(refKey(answer.token), answer);
          })
        : null,
    [convId],
  );

  /** Put a token where the typed word was (found again if the text moved while the name came). */
  const putToken = (token: RefToken, at: Typed | null): void => {
    const ed = editor.current;
    if (!ed) return;
    const text = tokenText(token);
    const now = readTyped(ed, kindsRef.current);
    const range = at && now && now.base === at.base && now.trigger.start === at.trigger.start ? now : null;
    if (range) {
      const block = ed.caretText();
      const next = block?.text.charAt(range.trigger.end) ?? '';
      ed.replace(range.base + range.trigger.start, range.base + range.trigger.end, text + (next && /\s/.test(next) ? '' : ' '));
      return;
    }
    insertAt(ed, text);
  };

  const after = (option: RefOption, token: RefToken): void => {
    if (option.id !== EVERYONE || option.kind !== 'person') noteUse(option, token.name);
    if (!NO_QUESTION.has(option.kind)) void accessQuestions(place, option, token);
  };

  const placed = (option: RefOption, name: string, at: Typed | null): void => {
    // A contact goes in as '@name' too (the server reads '@' as a person, else a contact).
    const token: RefToken = { kind: option.kind, name };
    putToken(token, at);
    setTyped(null);
    after(option, token);
  };

  // A suggestion that already has its name goes in at once (Enter, then typing on, never races it).
  const pick = (option: RefOption, at: Typed | null): void => {
    if (option.name) {
      placed(option, option.name, at);
      return;
    }
    mintName(option).then(
      (name) => placed(option, name, at),
      (error: unknown) => {
        if (!isCancel(error)) toast({ message: t('chat.refs.pickFailed'), tone: 'error' });
      },
    );
  };

  const people = usePeopleSuggest({
    typed,
    anchor,
    composing,
    members,
    group,
    onPick: (option) => pick(option, typed),
  });
  const otherTrigger = typed && typed.trigger.kind !== 'person' && typed.trigger.kind !== 'group' ? typed.trigger : null;
  const others = useRefSuggest({
    trigger: otherTrigger,
    anchor,
    kinds: kinds.filter((kind) => kind !== 'person' && kind !== 'contact' && kind !== 'group'),
    composing,
    onPick: (option) => pick(option, typed),
  });
  const shown = people.open ? people : others;

  const refresh = (): void => {
    const next = readTyped(editor.current, kindsRef.current);
    setTyped((was) => (sameTyped(was, next) ? was : next));
  };

  const openPicker = (): void => {
    const ed = editor.current;
    if (!ed || !kindsRef.current.length) return;
    people.dismiss();
    others.dismiss();
    const block = ed.caretText();
    const at = block ? block.base + block.caret : 0;
    setPicker({ anchor: caretAnchor(editor, () => at), at });
  };

  const pickFromPicker = async (option: RefOption): Promise<void> => {
    setPicker(null);
    const ed = editor.current;
    if (!ed) return;
    let name: string;
    try {
      name = await mintName(option);
    } catch (error) {
      if (!isCancel(error)) toast({ message: t('chat.refs.pickFailed'), tone: 'error' });
      return;
    }
    const token: RefToken = { kind: option.kind, name };
    ed.focus();
    insertAt(ed, tokenText(token));
    after(option, token);
  };

  const insertSign = (sign: string): void => {
    const ed = editor.current;
    if (!ed) return;
    const block = ed.caretText();
    const before = block ? block.text.charAt(block.caret - 1) : '';
    ed.insertText((before && !/[\s([{"']/.test(before) ? ' ' : '') + sign);
    refresh();
  };

  const onKey = (event: KeyboardEvent): boolean => {
    if (event.isComposing || event.key === 'Process') return false;
    if (people.open && people.onKey(event)) return true;
    return others.onKey(event);
  };

  const close = (): void => {
    people.dismiss();
    others.dismiss();
    setTyped(null);
  };

  const openGuide = (): void => {
    people.dismiss();
    others.dismiss();
    setGuide('open');
  };

  const signBar = phone && hasFocus && kinds.length > 0;
  const ui = (
    <>
      {people.ui}
      {others.ui}
      <RefPicker open={!!picker} anchor={picker?.anchor ?? null} kinds={kinds} onPick={(option) => void pickFromPicker(option)} onClose={() => setPicker(null)} />
      <SignBar open={signBar && !picker && guide === null} kinds={kinds} onSign={insertSign} onPicker={openPicker} onGuide={openGuide} />
      {guide ? (
        <RefGuide
          open={guide === 'open'}
          kinds={kinds}
          place="chat.conversation"
          everyone={group}
          onClose={() => setGuide('closing')}
          onClosed={() => setGuide(null)}
          onSign={(sign) => {
            editor.current?.focus();
            insertSign(sign);
          }}
        />
      ) : null}
    </>
  );

  return {
    ui,
    open: people.open || others.open,
    typing: typed !== null,
    listId: shown.listId,
    activeId: shown.activeId,
    refresh,
    onKey,
    close,
    openPicker,
    openGuide,
    focused: (on) => {
      clearTimeout(blurTimer.current);
      if (on) {
        setHasFocus(true);
        return;
      }
      // A click in the list or on the sign bar keeps focus; anything else closes them a moment later.
      blurTimer.current = setTimeout(() => {
        setHasFocus(false);
        setTyped(null);
      }, 150);
    },
    takeAnswers: () => {
      const taken = new Map(answers.current);
      answers.current.clear();
      return taken;
    },
    clearAnswers: () => answers.current.clear(),
  };
}

/** A token at the caret as a word of its own (a space before it when needed, and after). */
function insertAt(ed: ChatEditor, text: string): void {
  const block = ed.caretText();
  const before = block ? block.text.charAt(block.caret - 1) : '';
  const following = block ? block.text.charAt(block.caret) : '';
  const lead = before && !/[\s([{"']/.test(before) ? ' ' : '';
  const tail = following && /\s/.test(following) ? '' : ' ';
  ed.insertText(lead + text + tail);
}
