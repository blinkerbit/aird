// Stable keys for records and queries, shared by the cache, the core and the
// page's mirror of records.
import type { QuerySpec, Where } from './types';

/** JSON with object keys sorted, so equal values give equal text. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
    const body = entries.map(([key, item]) => JSON.stringify(key) + ':' + stableJson(item)).join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The cache's account key: one per source and account, so sources never collide. */
export function accountKey(where: Pick<Where, 'source' | 'account'>): string {
  return `${where.source}:${where.account}`;
}

/** One record, anywhere. */
export function recordKey(where: Where, id: string): string {
  return JSON.stringify([where.source, where.account, where.type, id]);
}

/** recordKey's text up to the id: `keyPrefix(where) + JSON.stringify(id) + ']'` is recordKey(where, id). Faster for long lists. */
export function keyPrefix(where: Where): string {
  return `${JSON.stringify([where.source, where.account, where.type]).slice(0, -1)},`;
}

export function parseRecordKey(key: string): { where: Where; id: string } {
  const [source, account, type, id] = JSON.parse(key) as [string, string, string, string];
  return { where: { source, account, type }, id };
}

/** What makes two queries the same list (not paging or properties). */
export function queryKey(spec: QuerySpec): string {
  return stableJson({ filter: spec.filter ?? null, sort: spec.sort ?? [], args: spec.args ?? {} });
}

/** One (source, account, type). */
export function typeKey(where: Where): string {
  return JSON.stringify([where.source, where.account, where.type]);
}
