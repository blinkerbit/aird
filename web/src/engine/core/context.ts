// What the core's parts share.
import type { Cache } from '../cache';
import { typeKey } from '../keys';
import type { CoreEvent } from '../protocol';
import type { SourceContext, SourceDef, TypeDef } from '../source-def';
import type { Tabs } from '../tabs';
import type { Where } from '../types';

export interface CoreContext {
  readonly cache: Cache;
  readonly sourceCtx: SourceContext;
  /** The source for an id ('jmap' or a section's); loads it on first use. */
  source(id: string): Promise<SourceDef>;
  readonly tabs: Tabs;
  emit(event: CoreEvent): void;
  now(): number;
  /** A background task failed; nobody waits for it. */
  report(error: unknown, task: string): void;
}

export type Rec = Readonly<Record<string, unknown>>;

export function typeDef(source: SourceDef, type: string): TypeDef {
  return source.types?.[type] ?? {};
}

/** Meta key holding the last state a type's cache is known to match. */
export function stateKey(where: Where): string {
  return `state:${typeKey(where)}`;
}

export const STATE_PREFIX = 'state:';

export function whereOf(item: Where): Where {
  return { source: item.source, account: item.account, type: item.type };
}

export function sameWhere(a: Where, b: Where): boolean {
  return a.source === b.source && a.account === b.account && a.type === b.type;
}
