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
