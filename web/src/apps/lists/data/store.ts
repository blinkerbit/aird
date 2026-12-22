// Lists on the page: the reader's index (lists and groups), one list's
// outline, and the changes the screens make. Everything goes through the
// engine (source.ts), so it shows at once, survives a reload and is sent when
// the device is online.
//
// Two gaps the engine leaves for an editor, filled here:
// * Edits to an item whose create hasn't reached the server yet don't show in
//   the engine's records, so the outline keeps its own copy of what was just
//   changed (`echo`) until the server has answered.
// * A new item leaves the engine's pending list as soon as the server took it,
//   a moment before the list's query lists it (and the page has no copy of it
//   in between). `fresh` keeps the newest copy seen and shows it meanwhile, so
//   a new line never blinks out (which would also take its caret away).
//
// End-to-end lists (record `e2e`, only with the e2ee flag): records are shown
// opened (e2ee/view.ts) and changes are sealed before they reach the engine
// (e2ee/write.ts), in the order they were made; the echo shows the plain text
// meanwhile. Copying such a list is done here, line by line.
import { signal } from '@preact/signals';
import { useEffect, useMemo } from 'preact/hooks';
import { getEngine, isEngineError, useQuery, useRecord } from '@engine';
import type { ChangeHandle, DataRecord, QueryState, Where } from '@engine';
import { toast } from '@kit/toast';
import { t } from '@shell';
import { e2eeFlag, itemField, listSpace, LOCKED, looksSealed, openNow } from '../e2ee/sealed';
import { openLine, openList, unindex } from '../e2ee/view';
import { deferred, inOrder, NoKeys, sealedCreate, sealLine, sealListFields, startsSealed } from '../e2ee/write';
import type { GroupRecord, ItemPatch, ItemRecord, ItemSend, ItemShown, ListRecord, Updates } from './model';
import { ME, newItemId, SOURCE, sortItems, statusFor, toItem } from './model';

export const listsWhere: Where = { source: SOURCE, account: ME, type: 'List' };
export const groupsWhere: Where = { source: SOURCE, account: ME, type: 'ListGroup' };
export const itemsWhere = (listId: string): Where => ({ source: SOURCE, account: listId, type: 'ListItem' });

/** Item fields where the newest edit wins on the server; edits to them carry the time they were made. */
const TIMED: readonly (keyof ItemPatch)[] = ['text', 'done', 'notes', 'dueAt', 'remindAt', 'kind', 'labels', 'status', 'priority', 'startAt', 'dueDate', 'repeat', 'allMustFinish', 'blockedBy'];
const SETTLE_MS = 1500;

interface Echo {
  readonly fields: ItemShown;
  readonly seq: number;
}

const echo = signal<ReadonlyMap<string, Echo>>(new Map());
let seq = 0;

interface Made {
  /** The newest copy seen: as created, then as the engine's pending list showed it. */
  readonly record: DataRecord;
  /** When the server took it; 0 while it hasn't. */
  readonly acceptedAt: number;
}

/** Items made on this device, by list, until the list's query has them. A new map when one is dropped, so outlines show it. */
const fresh = signal<ReadonlyMap<string, Map<string, Made>>>(new Map());
/** After this long with the server's list current and still without it, a made item was deleted elsewhere. */
const FRESH_MS = 15_000;

function madeHere(listId: string): Map<string, Made> {
  const all = fresh.peek();
  const mine = all.get(listId);
  if (mine) return mine;
  const next = new Map<string, Made>();
  fresh.value = new Map(all).set(listId, next);
  return next;
}

function dropFresh(listId: string, ids: Iterable<string>): void {
  const mine = fresh.peek().get(listId);
  if (!mine) return;
  let dropped = false;
  for (const id of ids) dropped = mine.delete(id) || dropped;
  if (dropped) fresh.value = new Map(fresh.peek());
}

function made(listId: string, created: readonly string[], handle: ChangeHandle): void {
  if (!created.length) return;
  handle.done.then(
    () => {
      const mine = fresh.peek().get(listId);
      for (const id of created) {
        const entry = mine?.get(id);
        if (entry) mine?.set(id, { ...entry, acceptedAt: Date.now() });
      }
      // Look again once it could count as deleted elsewhere.
      setTimeout(() => (fresh.value = new Map(fresh.peek())), FRESH_MS + 100);
    },
    // Refused, discarded or undone: it won't be on the server.
    () => dropFresh(listId, created),
  );
}

const echoKey = (listId: string, id: string) => `${listId}\n${id}`;

/**
 * Fields sent that aren't shown as sent: group ids (the record carries the
 * groups), create-only switches, the planner's take/drop/finish and the
 * assignees as usernames (ItemChange.shown says how they look meanwhile).
 */
const UNSHOWN: readonly string[] = ['groups', 'except', 'quiet', 'take', 'drop', 'finish', 'assignees', 'calendarTitle'];

function remember(listId: string, id: string, patch: ItemSend, extra: ItemShown = {}): number {
  const fields = { ...(Object.fromEntries(Object.entries(patch).filter(([name]) => !UNSHOWN.includes(name))) as ItemPatch), ...extra };
  seq += 1;
  const next = new Map(echo.value);
  next.set(echoKey(listId, id), { fields: { ...next.get(echoKey(listId, id))?.fields, ...fields }, seq });
  echo.value = next;
  return seq;
}

function forget(listId: string, id: string, mark: number): void {
  setTimeout(() => {
    const key = echoKey(listId, id);
    if (echo.value.get(key)?.seq !== mark) return;
    const next = new Map(echo.value);
    next.delete(key);
    echo.value = next;
  }, SETTLE_MS);
}

/** Load every row of a query (lists and outlines are small enough to hold whole). */
function useWhole(query: QueryState): void {
  const loaded = query.ids.length;
  useEffect(() => {
    if (query.total !== null && (loaded < query.total || query.ids.includes(undefined))) query.show(0, query.total);
  }, [query.total, loaded]);
}

function records<T>(where: Where, ids: readonly (string | undefined)[]): T[] {
  const engine = getEngine();
  const out: T[] = [];
  for (const id of ids) {
    if (!id) continue;
    const record = engine.record<DataRecord>(where, id).value;
    if (record) out.push((where.type === 'List' ? openList(record) : record) as unknown as T);
  }
  return out;
}

/** Lists made end-to-end on this device (their record may not have arrived yet). */
const sealedHere = new Set<string>();

/** Whether a list is end-to-end (its writes are sealed). */
export function isSealedList(listId: string): boolean {
  if (sealedHere.has(listId)) return true;
  return getEngine().record<DataRecord>(listsWhere, listId).peek()?.['e2e'] === true;
}

/** Whether an end-to-end list's calendar entries say "Aird task" (its owner chose so). */
function hidesCalendarTitles(listId: string): boolean {
  const raw = getEngine().record<DataRecord>(listsWhere, listId).peek();
  return raw?.['hideCalendarTitles'] === true;
}

/** An end-to-end list's title as shown (for the words its sealed alerts carry). */
function shownTitle(listId: string): string {
  const raw = getEngine().record<DataRecord>(listsWhere, listId).peek();
  const title = raw ? openList(raw)['title'] : '';
  return typeof title === 'string' ? title : '';
}

// --------------------------------------------------------------------------- index

export interface IndexState {
  readonly lists: readonly ListRecord[];
  readonly groups: readonly GroupRecord[];
  /** Lists created here that the server hasn't confirmed yet. */
  readonly pendingTitles: readonly string[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly stale: boolean;
  readonly refresh: () => void;
}

function together(...statuses: readonly string[]): IndexState['status'] {
  if (statuses.includes('error')) return 'error';
  return statuses.includes('loading') ? 'loading' : 'ready';
}

export function useIndex(): IndexState {
  const lists = useQuery({ ...listsWhere, pageSize: 500 });
  const groups = useQuery({ ...groupsWhere, pageSize: 200 });
  useWhole(lists);
  useWhole(groups);
  const status = together(lists.status, groups.status);
  return {
    lists: records<ListRecord>(listsWhere, lists.ids),
    groups: records<GroupRecord>(groupsWhere, groups.ids),
    pendingTitles: lists.pending.map((record) => (typeof record['title'] === 'string' ? record['title'] : '')),
    status,
    stale: lists.stale,
    refresh: () => {
      lists.refresh();
      groups.refresh();
    },
  };
}

/** One list, watched while shown: once deleted it reads as gone (null), even after the rail stops listing it. */
export function useListRecord(id: string | null): ListRecord | null | undefined {
  const { record } = useRecord<DataRecord>(id ? listsWhere : null, id);
  if (!id) return null;
  const shown = record ? openList(record) : record;
  return shown as unknown as ListRecord | null | undefined;
}

// --------------------------------------------------------------------------- outline

export interface OutlineState {
  /** Items in order, with this device's latest edits. */
  readonly items: readonly ItemRecord[];
  readonly status: 'loading' | 'ready' | 'error';
  readonly stale: boolean;
  readonly error: string | null;
}

const deletedElsewhere = (entry: Made, query: QueryState) =>
  query.status === 'ready' && !query.stale && entry.acceptedAt > 0 && Date.now() - entry.acceptedAt > FRESH_MS;

function itemOf(raw: DataRecord, listId: string, edits: ReadonlyMap<string, Echo>): ItemRecord {
  const item = toItem(openLine(raw, listId), listId);
  const local = edits.get(echoKey(listId, item.id));
  return local ? withEdits(item, local.fields) : item;
}

/** A line with edits not yet on the server: done and status stay one thing (docs/planner-api.md §2). */
export function withEdits(item: ItemRecord, fields: ItemShown): ItemRecord {
  const next = { ...item, ...fields };
  if (fields.status !== undefined && fields.done === undefined) return { ...next, done: next.kind === 'checkbox' && fields.status === 'done' };
  if (fields.done !== undefined && fields.status === undefined) return { ...next, status: statusFor(fields.done, item.status) };
  return next;
}

/** A record's item id: the engine marks creates still waiting to be sent with a leading #. */
const idOf = (raw: DataRecord) => raw.id.replace(/^#/, '');

/** The server's list, then creates still waiting to be sent, then items made here that the list doesn't have yet. */
function outlineItems(listId: string, where: Where, query: QueryState, mine: Map<string, Made> | undefined): ItemRecord[] {
  const engine = getEngine();
  const found = new Map<string, DataRecord>();
  const keep = (raw: DataRecord | null | undefined) => {
    const id = raw ? idOf(raw) : '';
    if (raw && id && !found.has(id)) found.set(id, raw);
  };
  for (const id of query.ids) {
    if (!id) continue;
    const record = engine.record<DataRecord>(where, id).value;
    // The list has it now; until its record arrives, the copy made here stands in.
    if (record) mine?.delete(id);
    keep(record ?? mine?.get(id)?.record);
  }
  for (const raw of query.pending) {
    const id = idOf(raw);
    const entry = mine?.get(id);
    if (entry) mine?.set(id, { ...entry, record: { ...raw, id } });
    keep(raw);
  }
  for (const [id, entry] of [...(mine ?? [])]) {
    if (deletedElsewhere(entry, query)) mine?.delete(id);
    else keep(entry.record);
  }
  const edits = echo.value;
  return sortItems([...found.values()].map((raw) => itemOf(raw, listId, edits)).filter((item) => item.id));
}

export function useOutline(listId: string): OutlineState {
  const where = useMemo(() => itemsWhere(listId), [listId]);
  const query = useQuery({ ...where, pageSize: 1000 });
  useWhole(query);
  return {
    items: outlineItems(listId, where, query, fresh.value.get(listId)),
    status: query.status,
    stale: query.stale,
    error: query.error ? query.error.message : null,
  };
}

// --------------------------------------------------------------------------- changes

/** What to tell the person when the server refused a change. */
/** The Planner's reasons a change was refused (docs/planner-api.md §12), in the SetError description or the error body. */
const REFUSALS = ['bad_status', 'bad_priority', 'bad_repeat', 'bad_date', 'bad_dependency', 'repeat_needs_due', 'not_allowed', 'plain_rejected'] as const;

/** Why the server refused, when it said in the Planner's words. */
export function plannerRefusal(error: unknown): string | null {
  if (!isEngineError(error)) return null;
  const said = [error.reason, ...Object.values(error.items ?? {}).map((item) => item.description)];
  const code = REFUSALS.find((known) => said.some((text) => text === known || text?.startsWith(`${known}:`)));
  return code ? t(`lists.error.${code}`) : null;
}

export function refusal(error: unknown): string {
  if (error instanceof NoKeys) return t('lists.e2ee.noKeys');
  const planner = plannerRefusal(error);
  if (planner) return planner;
  if (isEngineError(error)) {
    if (error.code === 'offline') return t('lists.error.offline');
    if (error.code === 'forbidden' || error.jmapType === 'forbidden') return t('lists.error.forbidden');
    if (error.code === 'not_found' || error.jmapType === 'notFound') return t('lists.error.gone');
  }
  return t('lists.error.save');
}

function watch(handle: ChangeHandle, after?: () => void): ChangeHandle {
  handle.done.then(
    () => after?.(),
    (error: unknown) => {
      after?.();
      // Undone or discarded: nothing to report.
      if (isEngineError(error) && error.code === 'aborted') return;
      // Refused for good (read-only, no access): drop it rather than keep retrying.
      if (isEngineError(error) && error.code === 'jmap') void getEngine().discard(handle.id);
      toast({ message: refusal(error), tone: 'error' });
    },
  );
  return handle;
}

export interface ItemChange {
  /** New items by id (ids are chosen here: see newItemId). */
  readonly create?: Readonly<Record<string, ItemSend>>;
  readonly update?: Updates | Readonly<Record<string, ItemSend>>;
  readonly destroy?: readonly string[];
  readonly label?: string;
  /** How updated lines look until the server answers, beyond the fields sent (assignees after take, drop or finish). */
  readonly shown?: Readonly<Record<string, ItemShown>>;
}

/** Send a change: sealed first for an end-to-end list (in order), else straight to the engine. */
interface ItemPayload {
  readonly create: Record<string, Record<string, unknown>>;
  readonly update: Record<string, Record<string, unknown>>;
  readonly destroy: readonly string[] | undefined;
  readonly label: string | undefined;
}

function sendItems(listId: string, payload: ItemPayload): ChangeHandle {
  type Changes = Record<string, Readonly<Record<string, unknown>>>;
  const shape = (create: Changes, update: Changes) => ({
    ...itemsWhere(listId),
    ...(Object.keys(create).length ? { create } : {}),
    ...(Object.keys(update).length ? { update } : {}),
    ...(payload.destroy?.length ? { destroy: payload.destroy } : {}),
    ...(payload.label ? { label: payload.label } : {}),
  });
  if (!isSealedList(listId)) return getEngine().change(shape(payload.create, payload.update));
  if (payload.destroy?.length) unindex(payload.destroy, 'line');
  const listTitle = shownTitle(listId);
  const current = (id: string) => {
    const raw = getEngine().record<DataRecord>(itemsWhere(listId), id).peek();
    if (!raw) return undefined;
    const open = toItem(openLine(raw, listId), listId);
    return { text: open.text, notes: open.notes, remindAt: open.remindAt, dueAt: open.dueAt, kind: open.kind };
  };
  const hideTitles = hidesCalendarTitles(listId);
  return deferred(
    inOrder(listId, async () => {
      const create: Changes = {};
      const update: Changes = {};
      for (const [id, props] of Object.entries(payload.create)) create[id] = await sealLine(id, props, { listId, listTitle, hideTitles });
      for (const [id, props] of Object.entries(payload.update)) update[id] = await sealLine(id, props, { listId, listTitle, current: current(id), hideTitles });
      return getEngine().change(shape(create, update));
    }),
  );
}

export function changeItems(listId: string, change: ItemChange): ChangeHandle {
  const now = Date.now();
  const create: Record<string, Record<string, unknown>> = {};
  for (const [id, props] of Object.entries(change.create ?? {})) {
    create[id] = { ...props, id, editedAt: now };
    madeHere(listId).set(id, { record: { ...create[id], id }, acceptedAt: 0 });
  }
  // Shown at once, before the engine has it: an end-to-end list's change reaches it only once sealed,
  // and the caret must be in the new line before the next key is typed.
  if (Object.keys(create).length) fresh.value = new Map(fresh.peek());
  if (change.destroy?.length) dropFresh(listId, change.destroy);
  const update: Record<string, Record<string, unknown>> = {};
  const marks: [string, number][] = [];
  for (const [id, patch] of Object.entries(change.update ?? {})) {
    const timed = TIMED.some((name) => name in patch);
    update[id] = timed ? { ...patch, editedAt: now } : { ...patch };
    marks.push([id, remember(listId, id, patch, change.shown?.[id])]);
  }
  const handle = sendItems(listId, { create, update, destroy: change.destroy, label: change.label });
  made(listId, Object.keys(create), handle);
  return watch(handle, () => {
    for (const [id, mark] of marks) forget(listId, id, mark);
  });
}

/**
 * The task fields of a line to send again, only those that aren't the
 * defaults: all of them to make it again (Undo), or for a copy (Duplicate, a
 * template) the ones that don't belong to its dates or people.
 */
export function taskFieldsOf(item: ItemRecord, use: 'again' | 'copy'): ItemSend {
  if (item.kind !== 'checkbox') return {};
  const shape = {
    ...(item.priority !== 'none' ? { priority: item.priority } : {}),
    ...(item.allMustFinish ? { allMustFinish: true } : {}),
  };
  if (use === 'copy') return shape;
  return {
    ...shape,
    ...(item.status !== 'todo' && item.status !== 'done' ? { status: item.status } : {}),
    ...(item.startAt ? { startAt: item.startAt } : {}),
    ...(item.dueDate ? { dueDate: item.dueDate } : {}),
    ...(item.repeat && item.dueAt ? { repeat: item.repeat } : {}),
    ...(item.assignees.length ? { assignees: item.assignees.map((person) => person.user) } : {}),
    ...(item.blockedBy.length ? { blockedBy: item.blockedBy } : {}),
  };
}

/** The fields to send to make `item` again (Undo after a delete): its references come back, nobody is notified again. */
export function recreate(item: ItemRecord): ItemSend {
  return {
    ...taskFieldsOf(item, 'again'),
    quiet: true,
    kind: item.kind,
    text: item.text,
    done: item.done,
    depth: item.depth,
    order: item.order,
    collapsed: item.collapsed,
    labels: item.labels,
    notes: item.notes,
    dueAt: item.dueAt,
    remindAt: item.remindAt,
    ...(item.members.length ? { members: item.members } : {}),
    ...(item.groups.length ? { groups: item.groups.map((group) => group.id) } : {}),
    ...(item.except.length ? { except: item.except } : {}),
  };
}

/** A copy of a line (Duplicate): the same text, notes, kind, indent and tags; references stay, nobody is notified again. */
export function copyOf(item: ItemRecord, order: string): ItemSend {
  return {
    quiet: true,
    kind: item.kind,
    text: item.text,
    done: false,
    depth: item.depth,
    order,
    collapsed: item.collapsed,
    labels: item.labels,
    notes: item.notes,
    ...taskFieldsOf(item, 'copy'),
  };
}

export type ListPatch = Partial<Pick<ListRecord, 'title' | 'notes' | 'kind' | 'visibility' | 'readOnly' | 'allowForward' | 'groupId' | 'roles' | 'view' | 'hideCalendarTitles' | 'isTemplate'>> & {
  readonly participants?: readonly string[];
  readonly tagIds?: readonly number[];
  /** Group ids on the list's people, and names excepted from them. */
  readonly groups?: readonly string[];
  readonly except?: readonly string[];
  /** Only when creating: copy this list's lines (Duplicate). */
  readonly copyOf?: string;
  /** Anyone who may pass the list on: give these people access ("Give people here access?"). */
  readonly addPeople?: readonly string[];
};

export function createList(props: ListPatch & { readonly title: string }): ChangeHandle {
  if (!e2eeFlag()) return watch(getEngine().change({ ...listsWhere, create: { list: { ...props } }, label: t('lists.change.create') }));
  // With encryption on here, a new private list is end-to-end; a copy of one is copied on this device.
  const source = props.copyOf ?? null;
  const sealedSource = source !== null && isSealedList(source);
  const handle = deferred(
    (async () => {
      if (!(await startsSealed(props))) {
        if (sealedSource) throw new NoKeys();
        return getEngine().change({ ...listsWhere, create: { list: { ...props } }, label: t('lists.change.create') });
      }
      const rest: Record<string, unknown> = { ...props };
      delete rest['copyOf'];
      const sealed = await sealedCreate(rest, claimList);
      sealedHere.add(String(sealed['id']));
      return getEngine().change({ ...listsWhere, create: { list: sealed }, label: t('lists.change.create') });
    })(),
  );
  if (source !== null) {
    void handle.done.then(
      (outcome) => {
        const made = outcome.created['list'];
        if (made && sealedHere.has(made)) void copyLines(source, made);
      },
      () => undefined,
    );
  }
  return watch(handle);
}

/** A fresh id for an end-to-end list (the server notes who claimed it). */
async function claimList(): Promise<string> {
  const reply = await getEngine().http.post<{ id: string }>('/api/next/lists/e2ee/claim', {});
  return reply.id;
}

/** Copy a list's lines into a new end-to-end list, on this device (the server can't read either). */
async function copyLines(sourceId: string, targetId: string): Promise<void> {
  const reply = await getEngine().http.post<{ list?: readonly Readonly<Record<string, unknown>>[] }>('/api/next/lists/get', { type: 'ListItem', account: sourceId, ids: null });
  const lines = await Promise.all((reply.list ?? []).map((raw) => openNowLine(raw, sourceId)));
  const create: Record<string, ItemSend> = {};
  for (const item of sortItems(lines)) {
    create[newItemId()] = { quiet: true, kind: item.kind, text: item.text, done: item.done, depth: item.depth, order: item.order, collapsed: item.collapsed, labels: item.labels, notes: item.notes, ...taskFieldsOf(item, 'copy') };
  }
  if (Object.keys(create).length) changeItems(targetId, { create, label: t('lists.change.duplicate') });
}

/**
 * An end-to-end list's tasks with a due date send their words for the
 * calendars again (its owner turned "Hide task titles in calendars" off):
 * the server can't read them, so this device does it.
 */
export async function resendCalendarTitles(listId: string): Promise<void> {
  if (!isSealedList(listId)) return;
  const reply = await getEngine().http.post<{ list?: readonly Readonly<Record<string, unknown>>[] }>('/api/next/lists/get', { type: 'ListItem', account: listId, ids: null });
  const lines = await Promise.all((reply.list ?? []).map((raw) => openNowLine(raw, listId)));
  const update: Record<string, ItemSend> = {};
  for (const item of lines) {
    // A line this device couldn't open stays as it is.
    const opened = !looksSealed(item.text) && item.text !== LOCKED;
    const words = (item.text.trim().split('\n', 1)[0] ?? '').trim();
    if (item.kind === 'checkbox' && item.dueAt && !item.done && words && opened) update[item.id] = { calendarTitle: words.slice(0, 200) };
  }
  if (Object.keys(update).length) changeItems(listId, { update, label: t('lists.change.calendarTitles') });
}

/** A line opened now (copying waits for each value). */
async function openNowLine(raw: Readonly<Record<string, unknown>>, listId: string): Promise<ItemRecord> {
  const id = typeof raw['id'] === 'string' ? raw['id'] : '';
  const space = listSpace(listId);
  const text = typeof raw['text'] === 'string' ? await openNow(space, itemField(id, 'text'), raw['text']) : '';
  const notes = typeof raw['notes'] === 'string' ? await openNow(space, itemField(id, 'notes'), raw['notes']) : '';
  let labels = Array.isArray(raw['labels']) ? (raw['labels'] as string[]) : [];
  const [first] = labels;
  if (labels.length === 1 && looksSealed(first)) {
    const opened = await openNow(space, itemField(id, 'labels'), first);
    try {
      labels = JSON.parse(opened) as string[];
    } catch {
      labels = [];
    }
  }
  return toItem({ ...raw, text, notes, labels }, listId);
}

export function updateList(id: string, patch: ListPatch, label = t('lists.change.update')): ChangeHandle {
  if (isSealedList(id) && ('title' in patch || 'notes' in patch)) {
    return watch(deferred(inOrder(id, async () => getEngine().change({ ...listsWhere, update: { [id]: await sealListFields(id, patch) }, label }))));
  }
  return watch(getEngine().change({ ...listsWhere, update: { [id]: { ...patch } }, label }));
}

/** Delete a list (its owner) or leave it (anyone it is shared with). */
export function removeList(id: string, label: string): ChangeHandle {
  if (isSealedList(id)) unindex([id], 'list');
  return watch(getEngine().change({ ...listsWhere, destroy: [id], label }));
}

export type GroupPatch = Partial<Pick<GroupRecord, 'name' | 'sortOrder'>> & { readonly participants?: readonly string[] };

export function createGroup(props: GroupPatch & { readonly name: string }): ChangeHandle {
  return watch(getEngine().change({ ...groupsWhere, create: { group: { ...props } }, label: t('lists.change.group') }));
}

export function updateGroup(id: string, patch: GroupPatch): ChangeHandle {
  return watch(getEngine().change({ ...groupsWhere, update: { [id]: { ...patch } }, label: t('lists.change.group') }));
}

export function removeGroup(id: string): ChangeHandle {
  return watch(getEngine().change({ ...groupsWhere, destroy: [id], label: t('lists.change.groupDelete') }));
}

/** Lists changed outside the engine (the old page's edits sent on the first visit): ask the server to announce their states. */
export async function nudge(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await getEngine().http.post('/api/next/lists/nudge', { ids });
}

// --------------------------------------------------------------------------- typing

const TYPING_MS = 700;
const typing = new Map<string, { listId: string; id: string; text: string; timer: ReturnType<typeof setTimeout> }>();

/** Show typed text at once; send it after a pause (or on flushText). */
export function typeText(listId: string, id: string, text: string): void {
  remember(listId, id, { text });
  const key = echoKey(listId, id);
  const waiting = typing.get(key);
  if (waiting) clearTimeout(waiting.timer);
  typing.set(key, { listId, id, text, timer: setTimeout(() => flushText(listId, id), TYPING_MS) });
}

/** Send typed text now: one item's, or every waiting item's of a list. */
export function flushText(listId: string, id?: string): void {
  for (const [key, waiting] of [...typing]) {
    if (waiting.listId !== listId || (id !== undefined && waiting.id !== id)) continue;
    clearTimeout(waiting.timer);
    typing.delete(key);
    changeItems(listId, { update: { [waiting.id]: { text: waiting.text } }, label: t('lists.change.text') });
  }
}

/** Text typed into an item and not sent yet, if any. */
export function waitingText(listId: string, id: string): string | undefined {
  return typing.get(echoKey(listId, id))?.text;
}

/** Forget typed text that won't be sent (the item went with another change). */
export function dropText(listId: string, id: string): void {
  const key = echoKey(listId, id);
  const waiting = typing.get(key);
  if (waiting) clearTimeout(waiting.timer);
  typing.delete(key);
  // Its echo goes too, unless a later change shows it.
  const shown = echo.value.get(key);
  if (shown) forget(listId, id, shown.seq);
}

/** Forget unsent typing and the edits shown ahead of the server (tests, between engines). */
export function resetEdits(): void {
  for (const waiting of typing.values()) clearTimeout(waiting.timer);
  typing.clear();
  echo.value = new Map();
  fresh.value = new Map();
}
