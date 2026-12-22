// Planner: a new list from a template. A template list of yours (isTemplate)
// is copied by the server (copyOf, or on this device for an end-to-end one);
// a built-in one (apps/planner/templates.ts) is made here, line by line.
import { t } from '@shell';
import type { ListView, TaskPriority } from '@lib/planner/types';
import type { ItemKind, ItemSend } from './model';
import { newItemId } from './model';
import { keysBetween } from './order';
import { changeItems, createList } from './store';

export interface TemplateLine {
  readonly text: string;
  readonly depth?: number;
  readonly kind?: ItemKind;
  readonly priority?: TaskPriority;
}

/** Make a list with these lines; resolves to its id (null when it couldn't be made). */
export async function listFromLines(title: string, lines: readonly TemplateLine[], view: ListView = 'outline'): Promise<string | null> {
  const outcome = await createList({ title, kind: 'todo', visibility: 'private', ...(view !== 'outline' ? { view } : {}) }).done;
  const id = outcome.created['list'] ?? null;
  if (!id || !lines.length) return id;
  const orders = keysBetween(null, null, lines.length);
  const create: Record<string, ItemSend> = {};
  lines.forEach((line, at) => {
    create[newItemId()] = {
      text: line.text,
      kind: line.kind ?? 'checkbox',
      depth: line.depth ?? 0,
      order: orders[at] ?? String(at),
      ...(line.priority && line.priority !== 'none' ? { priority: line.priority } : {}),
    };
  });
  changeItems(id, { create, label: t('lists.change.template') });
  return id;
}

/** Make a list from one of your template lists (the server copies its lines). */
export async function listFromTemplate(templateId: string, title: string, view?: ListView): Promise<string | null> {
  const outcome = await createList({ title, copyOf: templateId, kind: 'todo', visibility: 'private', ...(view ? { view } : {}) }).done;
  return outcome.created['list'] ?? null;
}
