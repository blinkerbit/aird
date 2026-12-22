// Writing to an end-to-end list: every text field is sealed before it goes to
// the engine (the server refuses plain text for such a list), and what the
// server can no longer read from the text comes alongside, worked out here:
//
//   mentions     the usernames the line names now (@ana): only new ones are told
//   refs         the references it uses ($$groceries…), as {kind, name}
//   remindPush   the reminder's words, sealed (sent when a time is set, and again when the line changes)
//   push         the change alert's words, sealed ("Groceries: Milk")
//   calendarTitle the first line of a task with a due date, in plain, for the
//                calendar entries of its people (docs/planner-api.md §5); not
//                sent while the list hides task titles in calendars
//
// Sealing takes a moment, so a change for an end-to-end list goes through
// `inOrder`: the engine gets them one after another, in the order made, and
// the screen gets a handle at once (`deferred`).
import type { E2EELib } from '@kit/e2ee/lib';
import type { ChangeHandle, ChangeOutcome } from '@engine';
import { getEngine } from '@engine';
import { findTokens } from '@lib/refs/parse';
import { t } from '@shell';
import { commentField, EVENT_TITLE_FIELD, itemField, keysOn, listSpace, NOTES_FIELD, plannerOn, remember, TITLE_FIELD } from './sealed';

type Props = Readonly<Record<string, unknown>>;

/** A handle for a change that reaches the engine later (after sealing). */
export function deferred(start: Promise<ChangeHandle>): ChangeHandle {
  let inner: ChangeHandle | null = null;
  const ready = start.then((handle) => (inner = handle));
  return {
    get id() {
      return inner?.id ?? '';
    },
    queued: ready.then((handle) => handle.queued),
    done: ready.then((handle): Promise<ChangeOutcome> => handle.done),
    undo: () => ready.then((handle) => handle.undo()),
  };
}

const chains = new Map<string, Promise<unknown>>();

/** Run `work` after the list's earlier sealed changes, so the engine gets them in order. */
export function inOrder<T>(listId: string, work: () => Promise<T>): Promise<T> {
  const before = chains.get(listId) ?? Promise.resolve();
  const next = before.then(work, work);
  chains.set(
    listId,
    next.catch(() => undefined),
  );
  return next;
}

/** The people and references named in a line's text and notes (the server can't read them any more). */
export function namedIn(...texts: readonly string[]): { mentions: string[]; refs: { kind: string; name: string }[] } {
  const mentions: string[] = [];
  const refs: { kind: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const token of findTokens(text)) {
      const key = `${token.kind}:${token.name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (token.kind === 'person') mentions.push(token.name);
      refs.push({ kind: token.kind, name: token.name });
    }
  }
  return { mentions, refs };
}

export interface LineContext {
  readonly listId: string;
  readonly listTitle: string;
  /** The line as it is now (for fields the change leaves alone), plain. */
  readonly current?: { readonly text: string; readonly notes: string; readonly remindAt: string | null; readonly dueAt?: string | null; readonly kind?: string };
  /** The list's calendar entries say "Aird task" (hideCalendarTitles): no calendarTitle. */
  readonly hideTitles?: boolean;
}

/** How long a calendar title may be (the entry's summary). */
const CALENDAR_TITLE_MAX = 200;

/** The words a task's calendar entries show, when it has a due date (planner only). */
export function calendarTitleOf(props: Props, context: LineContext): string | undefined {
  if (context.hideTitles) return undefined;
  const touched = 'text' in props || 'dueAt' in props || 'kind' in props || 'dueDate' in props;
  if (!touched) return undefined;
  const kind = typeof props['kind'] === 'string' ? props['kind'] : (context.current?.kind ?? 'checkbox');
  const dueAt = 'dueAt' in props ? props['dueAt'] : context.current?.dueAt;
  if (kind !== 'checkbox' || typeof dueAt !== 'string' || !dueAt) return undefined;
  const text = typeof props['text'] === 'string' ? props['text'] : (context.current?.text ?? '');
  const words = (text.trim().split('\n', 1)[0] ?? '').trim().slice(0, CALENDAR_TITLE_MAX);
  return words || undefined;
}

/** Why a write can't go: this device has no keys (the screen says so; nothing is sent). */
export class NoKeys extends Error {
  constructor() {
    super('lists: this device has no keys for the list');
  }
}

/** A line's labels sealed as one value (a one-element list); null when there are none to seal. */
async function sealLabels(handle: ReturnType<E2EELib['space']>, itemId: string, value: unknown): Promise<string[] | null> {
  if (!Array.isArray(value) || !value.length) return null;
  const labels = value as readonly string[];
  const sealed = await handle.sealJSON(itemField(itemId, 'labels'), labels);
  remember(sealed, JSON.stringify(labels));
  return [sealed];
}

/** A line's create or update with its text fields sealed (and the lists the server needs beside them). */
export async function sealLine(itemId: string, props: Props, context: LineContext): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const handle = lib.space(listSpace(context.listId));
  const out: Record<string, unknown> = { ...props };
  const seal = async (field: string, value: unknown) => {
    if (typeof value !== 'string' || !value) return value;
    const sealed = await handle.seal(field, value);
    remember(sealed, value);
    return sealed;
  };
  if ('text' in props) out['text'] = await seal(itemField(itemId, 'text'), props['text']);
  if ('notes' in props) out['notes'] = await seal(itemField(itemId, 'notes'), props['notes']);
  const labels = await sealLabels(handle, itemId, props['labels']);
  if (labels) out['labels'] = labels;
  const textChanged = 'text' in props || 'notes' in props;
  const text = typeof props['text'] === 'string' ? props['text'] : (context.current?.text ?? '');
  const notes = typeof props['notes'] === 'string' ? props['notes'] : (context.current?.notes ?? '');
  if (textChanged) {
    const named = namedIn(text, notes);
    out['mentions'] = named.mentions;
    out['refs'] = named.refs;
    const words = text.trim().split('\n', 1)[0] ?? '';
    out['push'] = await handle.sealPush({ title: context.listTitle || t('lists.untitled'), body: words || t('lists.e2ee.changed'), url: lineUrl(context.listId, itemId) });
  }
  if (plannerOn()) {
    const calendarTitle = calendarTitleOf(props, context);
    if (calendarTitle !== undefined) out['calendarTitle'] = calendarTitle;
  }
  const remindAt = 'remindAt' in props ? props['remindAt'] : context.current?.remindAt;
  const dueSet = 'remindAt' in props || 'dueAt' in props;
  if (remindAt === null && 'remindAt' in props) out['remindPush'] = null;
  else if ((dueSet || textChanged) && (remindAt || props['dueAt'])) {
    const words = text.trim().split('\n', 1)[0] ?? '';
    out['remindPush'] = await handle.sealPush({ title: context.listTitle || t('lists.untitled'), body: t('lists.e2ee.due', { text: words || t('lists.untitled') }), url: lineUrl(context.listId, itemId) });
  }
  return out;
}

export function lineUrl(listId: string, itemId: string): string {
  return `/lists?id=${encodeURIComponent(listId)}&note=${encodeURIComponent(itemId)}`;
}

/**
 * A comment on an end-to-end list's line: claim its id, then seal the body
 * (field comment:<id>) with the people it names and the alert's words.
 */
export async function sealComment(context: { readonly listId: string; readonly listTitle: string; readonly itemId: string }, body: string, claim: () => Promise<string>): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const handle = lib.space(listSpace(context.listId));
  const id = await claim();
  const sealed = await handle.seal(commentField(id), body);
  remember(sealed, body);
  const words = body.trim().split('\n', 1)[0] ?? '';
  return {
    id,
    body: sealed,
    mentions: namedIn(body).mentions,
    push: await handle.sealPush({ title: context.listTitle || t('lists.untitled'), body: words || t('lists.e2ee.changed'), url: lineUrl(context.listId, context.itemId) }),
  };
}

/** A comment's new words, sealed under its own id. */
export async function sealCommentEdit(listId: string, commentId: string, body: string): Promise<string> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const sealed = await lib.space(listSpace(listId)).seal(commentField(commentId), body);
  remember(sealed, body);
  return sealed;
}

/** A list's title and description sealed (other fields as they are). */
export async function sealListFields(listId: string, props: Props): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const handle = lib.space(listSpace(listId));
  const out: Record<string, unknown> = { ...props };
  for (const [name, field] of [
    ['title', TITLE_FIELD],
    ['notes', NOTES_FIELD],
  ] as const) {
    const value = props[name];
    if (typeof value === 'string' && value) {
      const sealed = await handle.seal(field, value);
      remember(sealed, value);
      out[name] = sealed;
    }
  }
  return out;
}

/** Whether a new list is made end-to-end: the person has keys here, and it is private. */
export async function startsSealed(props: Props): Promise<boolean> {
  if (props['visibility'] === 'public') return false;
  return (await keysOn()) !== null;
}

/**
 * Make a new end-to-end list: claim an id, make the space's first key (just
 * the maker, until people are added), then seal the title. Returns the
 * create's props, `id` included.
 */
export async function sealedCreate(props: Props, claim: () => Promise<string>): Promise<Props> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const id = await claim();
  const handle = lib.space(listSpace(id));
  if (!(await handle.ensure())) throw new NoKeys();
  return { ...(await sealListFields(id, props)), id, visibility: 'private' };
}

/** A meeting's title on an end-to-end list, sealed (field event:title: the server makes the meeting's id). */
export async function sealEventTitle(listId: string, title: string): Promise<string> {
  const lib = await keysOn();
  if (!lib) throw new NoKeys();
  const sealed = await lib.space(listSpace(listId)).seal(EVENT_TITLE_FIELD, title);
  remember(sealed, title);
  return sealed;
}

/** The meeting's field for its title (docs/build-notes/e2ee-built-G.md, "Meetings"). */
const MEET_TITLE_FIELD = 'title';

/**
 * A meeting made from an end-to-end list's event comes back as a draft with no
 * title: seal the title in the meeting's own space (`meet:<id>`) and send it,
 * with a sealed push for the invites. When that space can't be end-to-end
 * (someone invited hasn't turned encryption on) it gets the calendars' words
 * instead, so the list's text never goes out plain.
 */
export async function finishMeeting(meetId: string, title: string, listTitle: string): Promise<void> {
  const lib = await keysOn();
  const handle = lib?.space(`meet:${meetId}`);
  const ready = handle ? await handle.ensure().catch(() => false) : false;
  const url = `/meet?id=${encodeURIComponent(meetId)}`;
  const body: Record<string, unknown> = { title: t('lists.e2ee.meetFallback') };
  if (handle && ready) {
    body['title'] = await handle.seal(MEET_TITLE_FIELD, title);
    body['push'] = await handle.sealPush({ title, body: listTitle || t('lists.untitled'), url });
  }
  await getEngine().http.patch(`/api/meet/${encodeURIComponent(meetId)}`, body);
}
