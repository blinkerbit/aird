// Whether an Email still belongs in a query's results, decided here: archiving
// or reading a message changes its list at once, before the server answers.
// Three answers: true, false, or undefined when only the server can tell (text
// search, thread-wide conditions). Undefined leaves the row where it is.

type Rec = Readonly<Record<string, unknown>>;
type Tri = boolean | undefined;

function and(values: readonly Tri[]): Tri {
  if (values.includes(false)) return false;
  return values.every((value) => value === true) ? true : undefined;
}

function or(values: readonly Tri[]): Tri {
  if (values.includes(true)) return true;
  return values.every((value) => value === false) ? false : undefined;
}

function flags(record: Rec, property: string): Readonly<Record<string, unknown>> | undefined {
  const value = record[property];
  return value && typeof value === 'object' ? (value as Readonly<Record<string, unknown>>) : undefined;
}

function compareTime(record: Rec, iso: unknown, check: (time: number, limit: number) => boolean): Tri {
  const received = typeof record.receivedAt === 'string' ? Date.parse(record.receivedAt) : Number.NaN;
  const limit = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(received) || Number.isNaN(limit) ? undefined : check(received, limit);
}

function compareSize(record: Rec, bound: unknown, check: (size: number, limit: number) => boolean): Tri {
  return typeof record.size === 'number' && typeof bound === 'number' ? check(record.size, bound) : undefined;
}

const CONDITIONS: Readonly<Record<string, (record: Rec, value: unknown) => Tri>> = {
  inMailbox: (record, id) => {
    const boxes = flags(record, 'mailboxIds');
    return boxes && typeof id === 'string' ? boxes[id] === true : undefined;
  },
  inMailboxOtherThan: (record, ids) => {
    const boxes = flags(record, 'mailboxIds');
    if (!boxes || !Array.isArray(ids)) return undefined;
    return Object.keys(boxes).some((id) => boxes[id] === true && !ids.includes(id));
  },
  hasKeyword: (record, keyword) => {
    const keywords = flags(record, 'keywords');
    return keywords && typeof keyword === 'string' ? keywords[keyword] === true : undefined;
  },
  notKeyword: (record, keyword) => {
    const keywords = flags(record, 'keywords');
    return keywords && typeof keyword === 'string' ? keywords[keyword] !== true : undefined;
  },
  before: (record, iso) => compareTime(record, iso, (time, limit) => time < limit),
  after: (record, iso) => compareTime(record, iso, (time, limit) => time >= limit),
  minSize: (record, bound) => compareSize(record, bound, (size, limit) => size >= limit),
  maxSize: (record, bound) => compareSize(record, bound, (size, limit) => size < limit),
  hasAttachment: (record, wanted) =>
    typeof record.hasAttachment === 'boolean' && typeof wanted === 'boolean' ? record.hasAttachment === wanted : undefined,
};

export function emailMatches(record: Rec, filter: unknown): Tri {
  if (filter === null || filter === undefined) return true;
  if (typeof filter !== 'object') return undefined;
  const node = filter as Rec;
  if (typeof node.operator === 'string' && Array.isArray(node.conditions)) {
    const values = (node.conditions as unknown[]).map((condition) => emailMatches(record, condition));
    if (node.operator === 'AND') return and(values);
    if (node.operator === 'OR') return or(values);
    if (node.operator === 'NOT') {
      const any = or(values);
      return any === undefined ? undefined : !any;
    }
    return undefined;
  }
  return and(Object.entries(node).map(([name, value]) => CONDITIONS[name]?.(record, value)));
}

/** Mailboxes, calendars, address books: filters on a parent id and a role. */
/**
 * Filters of types listed whole (Calendar, AddressBook, Identity, …), which
 * have no server-side filter: { property: value } pairs, each equal. Anything
 * else (operators, objects) can't be told.
 */
export function fieldMatches(record: Rec, filter: unknown): Tri {
  if (filter === null || filter === undefined) return true;
  if (typeof filter !== 'object' || Array.isArray(filter) || 'operator' in filter) return undefined;
  const pairs = Object.entries(filter as Rec);
  if (pairs.some(([, value]) => value !== null && typeof value === 'object')) return undefined;
  return pairs.every(([name, value]) => (record[name] ?? null) === value);
}

export function containerMatches(record: Rec, filter: unknown): Tri {
  if (filter === null || filter === undefined) return true;
  if (typeof filter !== 'object' || 'operator' in filter) return undefined;
  const checks = Object.entries(filter as Rec).map(([name, value]): Tri => {
    if (name === 'parentId' || name === 'role') return (record[name] ?? null) === value;
    return undefined;
  });
  return and(checks);
}
