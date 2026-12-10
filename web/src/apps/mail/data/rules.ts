// Mail rules (Stalwart's x:MailRule): the server runs them on new mail. They
// have no /changes, so the page re-reads the list after each change.
//
// One Sieve script runs per account. Rules are Stalwart's "managed" script;
// an older mail app may have its own script active instead. Creating a rule
// makes Stalwart run "managed" and switch the other script off (day-one
// finding (c), aird/next/mail/README.md), and nothing here can switch a
// script on or off by itself (the gateway refuses it). So while another
// script is active, rules are shown read only, with a one-time import of what
// that script does; afterwards the page checks which script really runs.
import { signal } from '@preact/signals';
import { getEngine } from '@engine';
import type { JmapFilter } from '../query/jmap';
import { EMPTY_ACTIONS, EMPTY_CONDITIONS, ruleFilter, type MailRule, type RuleActions } from '../query/rules';
import { allIds } from './folders';
import { applyUpdates, type Done } from './mutate';
import { loadRecords } from './load';
import { MEMBER_PROPS } from './props';
import { has, whereOf, type Email } from './types';
import { stalwartJmap } from './stalwart';

export const rulesByAccount = signal<ReadonlyMap<string, readonly MailRule[]>>(new Map());

export interface ClientScript {
  readonly id: string;
  readonly name: string;
  readonly blobId: string;
}

function failure(result: Record<string, unknown> | undefined, field: 'notCreated' | 'notUpdated' | 'notDestroyed'): string | null {
  const failed = result?.[field] as Record<string, { type?: string; description?: string; properties?: string[] }> | undefined;
  const first = failed ? Object.values(failed)[0] : undefined;
  if (!first) return null;
  return [first.description || first.type || 'refused', first.properties?.join(', ')].filter(Boolean).join(': ');
}

function normalise(raw: Partial<MailRule> & { id: string }): MailRule {
  return {
    id: raw.id,
    name: raw.name ?? '',
    isEnabled: raw.isEnabled ?? true,
    position: raw.position ?? 0,
    conditions: { ...EMPTY_CONDITIONS, ...raw.conditions },
    actions: { ...EMPTY_ACTIONS, ...raw.actions },
  };
}

export async function readRules(account: string): Promise<readonly MailRule[]> {
  const [result] = await stalwartJmap([['x:MailRule/get', { accountId: account, ids: null }]]);
  const list = ((result?.list as readonly (Partial<MailRule> & { id: string })[] | undefined) ?? []).map(normalise).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));
  rulesByAccount.value = new Map(rulesByAccount.value).set(account, list);
  return list;
}

/** What Stalwart takes: no id, and only the properties a rule has. */
function body(rule: Omit<MailRule, 'id'>): Record<string, unknown> {
  return { name: rule.name, isEnabled: rule.isEnabled, position: rule.position, conditions: rule.conditions, actions: rule.actions };
}

/** Create (no id) or update a rule; returns its id. */
export async function saveRule(account: string, rule: Omit<MailRule, 'id'> & { id?: string }): Promise<string> {
  if (rule.id) {
    const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, update: { [rule.id]: body(rule) } }]]);
    const problem = failure(result, 'notUpdated');
    if (problem) throw new Error(problem);
    await readRules(account);
    return rule.id;
  }
  const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, create: { rule: body(rule) } }]]);
  const problem = failure(result, 'notCreated');
  if (problem) throw new Error(problem);
  const id = (result?.created as Record<string, { id: string }> | undefined)?.rule?.id ?? '';
  await readRules(account);
  return id;
}

export interface CreateResult {
  /** Ids of the rules made, in the order asked. */
  readonly made: readonly string[];
  /** Rules the server turned down, by name, with its reason. */
  readonly refused: readonly { readonly name: string; readonly reason: string }[];
}

/** Create several rules in one request; each is made or refused on its own. */
export async function createRules(account: string, rules: readonly Omit<MailRule, 'id'>[]): Promise<CreateResult> {
  if (!rules.length) return { made: [], refused: [] };
  const create = Object.fromEntries(rules.map((rule, index) => [`r${index}`, body(rule)]));
  const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, create }]]);
  const created = (result?.created ?? {}) as Readonly<Record<string, { id: string } | undefined>>;
  const notCreated = (result?.notCreated ?? {}) as Readonly<Record<string, { type?: string; description?: string; properties?: string[] } | undefined>>;
  const made: string[] = [];
  const refused: { name: string; reason: string }[] = [];
  rules.forEach((rule, index) => {
    const id = created[`r${index}`]?.id;
    const error = notCreated[`r${index}`];
    if (id) made.push(id);
    else refused.push({ name: rule.name, reason: error ? [error.description || error.type || 'refused', error.properties?.join(', ')].filter(Boolean).join(': ') : 'refused' });
  });
  await readRules(account);
  return { made, refused };
}

export async function deleteRules(account: string, ids: readonly string[]): Promise<void> {
  const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, destroy: ids }]]);
  const problem = failure(result, 'notDestroyed');
  if (problem) throw new Error(problem);
  await readRules(account);
}

/** Put rules in this order (positions 0, 1, 2 …). */
export async function reorderRules(account: string, ids: readonly string[]): Promise<void> {
  const update = Object.fromEntries(ids.map((id, position) => [id, { position }]));
  const [result] = await stalwartJmap([['x:MailRule/set', { accountId: account, update }]]);
  const problem = failure(result, 'notUpdated');
  if (problem) throw new Error(problem);
  await readRules(account);
}

/** Another app's Sieve script, when one is active instead of the rules. */
export async function activeClientScript(account: string): Promise<ClientScript | null> {
  const [result] = await getEngine().jmap([['SieveScript/get', { accountId: account, ids: null }]]);
  const list = (result?.list as readonly { id: string; name?: string | null; blobId: string; isActive?: boolean }[] | undefined) ?? [];
  const active = list.find((script) => script.isActive && script.name !== 'managed');
  return active ? { id: active.id, name: active.name ?? '', blobId: active.blobId } : null;
}

export async function scriptText(account: string, script: ClientScript): Promise<string> {
  const blob = await getEngine().download(account, script.blobId, `${script.name || 'script'}.sieve`, 'application/sieve');
  return blob.text();
}

/** The Sieve script Stalwart writes from the rules (read only), or null before there is one. */
export async function managedScript(account: string): Promise<ClientScript | null> {
  const [result] = await getEngine().jmap([['SieveScript/get', { accountId: account, ids: null }]]);
  const list = (result?.list as readonly { id: string; name?: string | null; blobId: string }[] | undefined) ?? [];
  const managed = list.find((script) => script.name === 'managed');
  return managed ? { id: managed.id, name: 'managed', blobId: managed.blobId } : null;
}

export interface RunResult {
  readonly matched: number;
  readonly changed: number;
  readonly done: Done | null;
}

export interface RunScope {
  /** One folder, or null for all mail except these. */
  readonly folder: string | null;
  /** Folders a rule never reaches (Trash, Junk, Sent, Drafts: rules only see arriving mail). */
  readonly skip: readonly string[];
  /** Where Delete puts mail. */
  readonly trash: string | null;
}

/** Where a rule puts mail: the folder it moves to (Trash for Delete), and the folders it copies to. */
interface Placement {
  readonly target: string | null;
  readonly copyTo: readonly string[];
}

/**
 * The folder change for one message. Moving sets all its folders at once (the
 * target and the copies), unless it is only in the target already; copying
 * alone adds the folders it is not in yet.
 */
function folderPatch({ target, copyTo }: Placement, email: Email): Record<string, unknown> {
  if (!target) return Object.fromEntries(copyTo.filter((box) => !has(email.mailboxIds, box)).map((box) => [`mailboxIds/${box}`, true]));
  const boxes = Object.keys(email.mailboxIds ?? {});
  if (boxes.length === 1 && boxes[0] === target) return {};
  return { mailboxIds: Object.fromEntries([target, ...copyTo].map((box) => [box, true])) };
}

/** The change a rule makes to one message, leaving out what is so already. */
function rulePatch(actions: RuleActions, place: Placement, email: Email): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const keyword of Object.keys(actions.addKeywords)) if (!has(email.keywords, keyword)) patch[`keywords/${keyword}`] = true;
  for (const keyword of Object.keys(actions.removeKeywords)) if (has(email.keywords, keyword)) patch[`keywords/${keyword}`] = null;
  return Object.assign(patch, folderPatch(place, email));
}

/**
 * Do what a rule does to mail already here: move, copy, tags, read and
 * starred, delete (to Trash). Forwarding, replies and rejections only happen
 * to new mail. Moving takes mail out of the folder it is in.
 */
export async function runOnExisting(account: string, rule: MailRule, scope: RunScope, label: string): Promise<RunResult> {
  const filter = ruleFilter(rule.conditions);
  if (!filter) throw new Error('unsearchable');
  const where: JmapFilter = scope.folder ? { inMailbox: scope.folder } : { inMailboxOtherThan: [...scope.skip] };
  const ids = await allIds(account, { operator: 'AND', conditions: [filter, where] });
  if (!ids.length) return { matched: 0, changed: 0, done: null };
  const { actions } = rule;
  const records = await loadRecords<Email>(whereOf(account, 'Email'), ids, MEMBER_PROPS);
  const place: Placement = { target: actions.discard ? scope.trash : (Object.keys(actions.moveTo)[0] ?? null), copyTo: Object.keys(actions.copyTo) };
  const update = new Map<string, Record<string, unknown>>();
  for (const id of ids) {
    const email = records.get(id);
    const patch = email ? rulePatch(actions, place, email) : {};
    if (Object.keys(patch).length) update.set(id, patch);
  }
  return { matched: ids.length, changed: update.size, done: update.size ? applyUpdates(account, update, label) : null };
}

/** How much mail each rule matches now (null: it can't be searched for). */
export async function countMatches(account: string, rules: readonly MailRule[], skip: readonly string[]): Promise<ReadonlyMap<string, number | null>> {
  const out = new Map<string, number | null>();
  const searchable = rules.filter((rule) => {
    const ok = !!ruleFilter(rule.conditions);
    if (!ok) out.set(rule.id, null);
    return ok;
  });
  for (let at = 0; at < searchable.length; at += 16) {
    const chunk = searchable.slice(at, at + 16);
    const calls = chunk.map((rule): [string, Record<string, unknown>] => ['Email/query', { accountId: account, filter: { operator: 'AND', conditions: [ruleFilter(rule.conditions), { inMailboxOtherThan: [...skip] }] }, calculateTotal: true, limit: 0 }]);
    const results = await getEngine().jmap(calls);
    chunk.forEach((rule, index) => {
      const total = results[index]?.total;
      out.set(rule.id, typeof total === 'number' ? total : null);
    });
  }
  return out;
}
