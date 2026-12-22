// References in the event editor's description: type '@', '!!', '$$' … (or
// press Ctrl/⌘+K) to put in a person, an event, a list. The description is
// stored as other calendar apps and Stalwart's invitations read it: each
// reference written out as text and a link (linkRefsInText). The editor reads
// those back as tokens when it opens, and an untouched description is sent
// back exactly as it was.
//
// The event's guests who are Aird people are the place's people: picking your
// own email, event or file asks "Let people here see it?", a list or poll some
// of them can't open "Give people here access?". The answers wait for the save
// and are acted on only once it went through, after the references are
// recorded for the event (the server checks those before it shares anything).
//
//   const [opened] = useState(() => openedDraft(request.draft));
//   const refs = useDescriptionRefs({ request, opened, draft, setDraft, mine });
//   <DescriptionField value={draft.description} onValue={…} place={refs.place} />
//   save: saveDraft({ draft: await refs.stored(draft), …, onSaved: (saved) => refs.saved(saved, draft) })
import { useEffect, useRef, useState } from 'preact/hooks';
import type { RefAccessAnswer, RefPlace, RefToken, ResolvedRef } from '@contracts/refs';
import type { ChangeHandle } from '@engine';
import { isEngineError } from '@engine';
import { TextArea } from '@kit/field';
import { isSealedText, LOCKED, OPENING, openedEntry, openTitle, RefGuideButton, useRefInput } from '@kit/ref';
import { toast } from '@kit/toast';
import { setUses, shareRef } from '@lib/refs/api';
import { linkRefsInText } from '@lib/refs/mail';
import { refKey } from '@lib/refs/parse';
import { kindDef } from '@lib/refs/registry';
import { peekRefEntry, resolveNow } from '@lib/refs/resolve';
import { t } from '@shell';
import type { Draft } from '../draft';
import { newUid } from '../model/edit';
import type { Occurrence } from '../model/occurrences';
import { descriptionTokens, hasRefLinks, unlinkRefs } from '../model/refs';
import { airdUsernames, syncEventRefs } from './sync';

/** The EntityKind of an event as a place references are written in (its id: the event's uid, the same for every guest). */
export const EVENT_PLACE = 'calendar.event';

/** A save the engine took: what it changed. */
export interface SavedEvent {
  readonly handles: readonly ChangeHandle[];
  readonly account: string;
  /** The event changed in place; null for a new event (or a copy made in another account). */
  readonly eventId: string | null;
}

/** A title as it reads here: a sealed one (end to end) opened on this device, or nothing while it can't be. */
const readTitle = (title: string | undefined): string | undefined => (title === OPENING || title === LOCKED ? undefined : title);
const cachedTitle = (token: RefToken) => readTitle(openedEntry(peekRefEntry(token)).value?.title);

/**
 * For text that leaves Aird (the event as stored, guests' invites): a sealed
 * title isn't written out, only the reference (it reads back by its link).
 */
const unsealed = (item: ResolvedRef | undefined): ResolvedRef | undefined => (item && isSealedText(item.title) ? { ...item, title: '' } : item);

/** The draft as the editor shows it: references written out as links are tokens again (by the titles known so far). */
export function openedDraft(draft: Draft): Draft {
  if (!hasRefLinks(draft.description)) return draft;
  return { ...draft, description: unlinkRefs(draft.description, cachedTitle) };
}

async function answersFor(tokens: readonly RefToken[]): Promise<ReadonlyMap<string, ResolvedRef>> {
  const out = new Map<string, ResolvedRef>();
  if (!tokens.length) return out;
  try {
    for (const item of await resolveNow(tokens)) out.set(refKey(item), item);
  } catch {
    // Offline or failing: what's known already.
  }
  for (const token of tokens) {
    const known = peekRefEntry(token).value;
    if (known && !out.has(refKey(token))) out.set(refKey(token), known);
  }
  return out;
}

/** Text with its tokens written out as text and links, the way the event stores it. */
export async function linkedText(text: string): Promise<string> {
  const tokens = descriptionTokens(text);
  if (!tokens.length) return text;
  const answers = await answersFor(tokens);
  return linkRefsInText(text, (token) => unsealed(answers.get(refKey(token))));
}

/** Act on a "yes" given while editing, now that the event is saved. Never throws. */
async function act(answer: RefAccessAnswer, placeId: string): Promise<void> {
  const title = answer.option.title;
  try {
    const def = await kindDef(answer.option.kind);
    if (!def) return;
    if (answer.question === 'share') {
      if (!def.snapshot) return;
      const snapshot = await def.snapshot(answer.option);
      const files = def.shareFiles ? await def.shareFiles(answer.option) : undefined;
      await shareRef({ token: answer.token, place: { kind: EVENT_PLACE, id: placeId }, snapshot, ...(files ? { files } : {}) });
      toast({ message: t('core.refs.share.done', { title }), tone: 'success', timeoutMs: 3000 });
      return;
    }
    if (!def.share || !answer.people.length) return;
    await def.share(answer.option, answer.people);
    toast({ message: t('core.refs.access.done', { title }), tone: 'success', timeoutMs: 3000 });
  } catch {
    toast({ message: t('core.refs.share.failed', { title }), tone: 'error' });
  }
}

export interface DescriptionRefsOptions {
  readonly request: { readonly draft: Draft; readonly occurrence: Occurrence | null };
  /** openedDraft(request.draft): what the editor started with. */
  readonly opened: Draft;
  readonly draft: Draft;
  readonly setDraft: (update: (now: Draft) => Draft) => void;
  /** I organise it (or it is simply mine): only then are the people here given anything. */
  readonly mine: boolean;
}

export interface DescriptionRefs {
  /** The event's uid (made now for a new event: give it to newEvent). */
  readonly uid: string;
  readonly place: RefPlace | null;
  /** What "unchanged" means for this editor (the description read back as tokens). */
  readonly baseline: Draft;
  /** The draft to save: its description as stored (an untouched one exactly as it was). */
  stored(draft: Draft): Promise<Draft>;
  /** The save went through: record the references for the event, then act on the answers. */
  saved(saved: SavedEvent, draft: Draft): void;
}

export function useDescriptionRefs({ request, opened, draft, setDraft, mine }: DescriptionRefsOptions): DescriptionRefs {
  const original = request.occurrence?.base ?? null;
  const [uid] = useState(() => original?.uid || newUid());
  const [baseline, setBaseline] = useState(opened);
  const [people, setPeople] = useState<readonly string[]>([]);
  const latest = useRef(draft);
  latest.current = draft;
  const peopleNow = useRef(people);
  peopleNow.current = people;
  /** Answers to the questions after a pick, by token and question: acted on after the save. */
  const answers = useRef(new Map<string, RefAccessAnswer>());

  // Once the references are resolved, read the description back by their real titles (unless typing started).
  useEffect(() => {
    const stored = request.draft.description;
    if (opened.description === stored) return;
    let live = true;
    void answersFor(descriptionTokens(opened.description))
      .then(async (found) => new Map(await Promise.all([...found].map(async ([key, item]) => [key, readTitle(await openTitle(item))] as const))))
      .then((titles) => {
        if (!live) return;
        const refined = unlinkRefs(stored, (token) => titles.get(refKey(token)));
        if (refined === opened.description || latest.current.description !== opened.description) return;
        setDraft((now) => ({ ...now, description: refined }));
        setBaseline((now) => ({ ...now, description: refined }));
      });
    return () => {
      live = false;
    };
  }, []);

  // The guests who are Aird people: who the questions after a pick are about.
  const guestKey = draft.guests.map((guest) => guest.address).join(',');
  useEffect(() => {
    let live = true;
    if (!draft.guests.length) {
      setPeople([]);
      return;
    }
    void airdUsernames(draft.guests.map((guest) => guest.address)).then((found) => {
      if (live) setPeople([...new Set(found.values())]);
    });
    return () => {
      live = false;
    };
  }, [guestKey]);

  const place: RefPlace | null = mine
    ? {
        kind: EVENT_PLACE,
        id: uid,
        title: draft.title.trim() || t('calendar.untitled'),
        people: () => peopleNow.current,
        canShare: () => true,
        onAnswer: (answer) => {
          answers.current.set(`${answer.question}:${refKey(answer.token)}`, answer);
        },
      }
    : null;

  const stored = async (next: Draft): Promise<Draft> => {
    if (next.description === baseline.description) return { ...next, description: request.draft.description };
    return { ...next, description: await linkedText(next.description) };
  };

  const saved = (change: SavedEvent, at: Draft): void => {
    const tokens = descriptionTokens(at.description);
    const had = hasRefLinks(request.draft.description);
    const pending = [...answers.current.values()].filter((answer) => answer.yes && tokens.some((token) => refKey(token) === refKey(answer.token)));
    answers.current.clear();
    const title = at.title.trim() || t('calendar.untitled');
    const guests = at.guests.map((guest) => guest.address);
    void Promise.all(change.handles.map((handle) => handle.done))
      .then(async () => {
        if (mine && (tokens.length || had)) {
          try {
            const found = await airdUsernames(guests);
            await setUses({ kind: EVENT_PLACE, id: uid, title }, tokens, [...new Set(found.values())]);
          } catch (error) {
            console.warn('Calendar: recording the references in the description failed', error);
            return;
          }
          for (const answer of pending) await act(answer, uid);
        }
        if (change.eventId) await syncEventRefs(change.account, change.eventId);
      })
      .catch((error: unknown) => {
        // Undone before it was sent: nothing changed.
        if (isEngineError(error, 'aborted')) return;
        console.warn('Calendar: updating references after saving failed', error);
      });
  };

  return { uid, place, baseline, stored, saved };
}

export interface DescriptionFieldProps {
  readonly value: string;
  readonly onValue: (text: string) => void;
  readonly place: RefPlace | null;
}

/** The description box, with suggestions for references under the caret. */
export function DescriptionField({ value, onValue, place }: DescriptionFieldProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  const refs = useRefInput(box, { place });
  return (
    <>
      <TextArea ref={box} label={t('calendar.editor.description')} value={value} onValue={onValue} rows={3} labelAction={<RefGuideButton onOpen={refs.openGuide} />} />
      {refs.ui}
    </>
  );
}
