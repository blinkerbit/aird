// What an import will do: new cards to create, existing ones to update, and
// duplicates to skip. A card matches an existing one by uid, then by email,
// phone or full name, the same keys the duplicate finder uses.
import type { Card, CardDraft } from './card';
import { matchKeys, mergeCards } from './dedupe';
import { diffCard } from './patch';

export type DuplicateMode = 'skip' | 'update' | 'add';

export interface ImportPlan {
  readonly create: readonly CardDraft[];
  readonly update: readonly { readonly id: string; readonly patch: Readonly<Record<string, unknown>> }[];
  /** Matched an existing card (or an earlier one in the file) and were left out. */
  readonly skipped: number;
  /** Matched an existing card that already had everything. */
  readonly unchanged: number;
}

type Target = { readonly kind: 'existing'; readonly card: Card } | { readonly kind: 'new'; readonly index: number };

function indexExisting(existing: readonly Card[]): { byUid: Map<string, Card>; byKey: Map<string, Target> } {
  const byUid = new Map<string, Card>();
  const byKey = new Map<string, Target>();
  for (const card of existing) {
    if (card.kind === 'group') continue;
    if (card.uid) byUid.set(card.uid, card);
    for (const { key } of matchKeys(card)) if (!byKey.has(key)) byKey.set(key, { kind: 'existing', card });
  }
  return { byUid, byKey };
}

function findTarget(draft: CardDraft, byUid: ReadonlyMap<string, Card>, byKey: ReadonlyMap<string, Target>): Target | null {
  const sameUid = draft.uid ? byUid.get(draft.uid) : undefined;
  if (sameUid) return { kind: 'existing', card: sameUid };
  if (draft.kind === 'group') return null;
  for (const { key } of matchKeys(draft)) {
    const target = byKey.get(key);
    if (target) return target;
  }
  return null;
}

interface Planner {
  readonly byUid: ReadonlyMap<string, Card>;
  readonly byKey: Map<string, Target>;
  readonly create: CardDraft[];
  readonly updated: Map<string, { before: Card; after: CardDraft }>;
  skipped: number;
}

function addDraft(plan: Planner, draft: CardDraft, mode: DuplicateMode): void {
  const target = mode === 'add' ? null : findTarget(draft, plan.byUid, plan.byKey);
  if (target && mode === 'skip') {
    plan.skipped += 1;
  } else if (target?.kind === 'existing') {
    const entry = plan.updated.get(target.card.id) ?? { before: target.card, after: target.card };
    plan.updated.set(target.card.id, { ...entry, after: mergeCards([entry.after, draft]) });
  } else if (target?.kind === 'new') {
    plan.create[target.index] = mergeCards([plan.create[target.index] ?? {}, draft]);
  } else {
    const index = plan.create.push(draft) - 1;
    for (const { key } of matchKeys(draft)) if (!plan.byKey.has(key)) plan.byKey.set(key, { kind: 'new', index });
  }
}

/** Plan an import of `incoming` cards into an account that has `existing` ones. */
export function planImport(existing: readonly Card[], incoming: readonly CardDraft[], mode: DuplicateMode): ImportPlan {
  const plan: Planner = { ...indexExisting(existing), create: [], updated: new Map(), skipped: 0 };
  for (const draft of incoming) addDraft(plan, draft, mode);
  const update: { id: string; patch: Record<string, unknown> }[] = [];
  let unchanged = 0;
  for (const [id, { before, after }] of plan.updated) {
    const patch = diffCard(before, after);
    if (Object.keys(patch).length) update.push({ id, patch });
    else unchanged += 1;
  }
  return { create: plan.create, update, skipped: plan.skipped, unchanged };
}
