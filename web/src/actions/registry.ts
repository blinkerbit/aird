// Every action the app knows, from every section's manifest. Buttons, menus,
// keys, swipes, the command bar and bulk bars all read the same definitions.
import { signal } from '@preact/signals';
import type { ActionContext, ActionDef } from '@contracts/actions';
import type { SectionManifest } from '@contracts/section';
import type { EntityRef } from '@contracts/wire.generated';

/** By id. A signal, so components reading actions re-render when sections add theirs. */
const defs = signal<ReadonlyMap<string, ActionDef>>(new Map());

/** What actions act on now: the shell sets section and route, sections set the selection. */
export const actionContext = signal<ActionContext>({ selection: [], section: '', route: '' });

export function registerActions(list: readonly ActionDef[]): () => void {
  const next = new Map(defs.value);
  for (const def of list) next.set(def.id, def);
  defs.value = next;
  return () => {
    const left = new Map(defs.value);
    for (const def of list) if (left.get(def.id) === def) left.delete(def.id);
    defs.value = left;
  };
}

export function getAction(id: string): ActionDef | undefined {
  return defs.value.get(id);
}

export function listActions(): ActionDef[] {
  return [...defs.value.values()];
}

export interface ActionFilter {
  readonly group?: string;
  /** Only actions that run on many items at once. */
  readonly bulk?: boolean;
  /** Only actions that may be put on a swipe. */
  readonly swipe?: boolean;
  /** Only this section's actions (and the shell's 'core.*' ones). */
  readonly section?: string;
}

export function applies(def: ActionDef, ctx: ActionContext): boolean {
  try {
    return def.when(ctx);
  } catch {
    return false;
  }
}

/** Actions that apply in this context, in registration order. */
export function actionsFor(ctx: ActionContext, filter: ActionFilter = {}): ActionDef[] {
  return listActions().filter((def) => {
    if (filter.group !== undefined && def.group !== filter.group) return false;
    if (filter.bulk && !def.bulk) return false;
    if (filter.swipe && !def.swipe) return false;
    if (filter.section !== undefined && !def.id.startsWith(`${filter.section}.`) && !def.id.startsWith('core.')) return false;
    return applies(def, ctx);
  });
}

const loading = new Map<string, Promise<void>>();

/** Load a section's actions once (on first visit, or when the command bar opens). */
export function loadSectionActions(section: SectionManifest): Promise<void> {
  const load = section.actions;
  if (!load) return Promise.resolve();
  let pending = loading.get(section.id);
  if (!pending) {
    pending = load().then(
      (list) => {
        registerActions(list);
      },
      (error: unknown) => {
        loading.delete(section.id);
        throw error;
      },
    );
    loading.set(section.id, pending);
  }
  return pending;
}

/**
 * Finds a section by id for the person signed in: undefined when there is no
 * such section or they may not use it. Actions can't see the shell's manifests,
 * so the shell sets this at start; until then only registered actions are known.
 */
export type SectionLookup = (sectionId: string) => SectionManifest | undefined | Promise<SectionManifest | undefined>;

let lookup: SectionLookup | null = null;

/** Where other sections' actions come from (the shell, at start). Returns a function that puts the previous lookup back. */
export function setSectionLookup(find: SectionLookup): () => void {
  const before = lookup;
  lookup = find;
  return () => {
    lookup = before;
  };
}

/**
 * The action with this id, loading its section's actions first when nobody has
 * yet: another section's action, before the person visited that section or
 * opened the command bar. The section is the id's prefix ('share.create' is
 * Share's). Undefined when no section the person may use defines it, or when
 * its actions fail to load (a later call tries again).
 */
export async function ensureAction(id: string): Promise<ActionDef | undefined> {
  const known = getAction(id);
  if (known) return known;
  const dot = id.indexOf('.');
  if (dot <= 0 || !lookup) return undefined;
  try {
    const section = await lookup(id.slice(0, dot));
    if (section) await loadSectionActions(section);
  } catch {
    return undefined;
  }
  return getAction(id);
}

/** Where the shell is: clears the selection when the section changes. */
export function setLocation(section: string, route: string): void {
  const current = actionContext.value;
  if (current.section === section && current.route === route) return;
  actionContext.value = { section, route, selection: current.section === section ? current.selection : [] };
}

/** What the person selected (or opened) in the section. */
export function setSelection(selection: readonly EntityRef[]): void {
  actionContext.value = { ...actionContext.value, selection };
}
