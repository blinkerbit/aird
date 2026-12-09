// Walking query trees: what compilers and hints need.
import type { QueryNode } from '@contracts/query';

type TermNode = Extract<QueryNode, { op: 'term' }>;

/** Every term, with whether it sits under a 'not'. */
export function termsOf(node: QueryNode | null, negated = false): { term: TermNode; negated: boolean }[] {
  if (!node) return [];
  switch (node.op) {
    case 'term':
      return [{ term: node, negated }];
    case 'not':
      return termsOf(node.child, !negated);
    default:
      return node.children.flatMap((child) => termsOf(child, negated));
  }
}

/** Field names used (free text is null). */
export function fieldsOf(node: QueryNode | null): Set<string | null> {
  return new Set(termsOf(node).map(({ term }) => term.field));
}

/** Fields a backend can't search, for a "not supported here" hint. */
export function unsupportedFields(node: QueryNode | null, supported: readonly string[]): string[] {
  return [...fieldsOf(node)].filter((field): field is string => field !== null && !supported.includes(field));
}

/** A copy with each term replaced (null drops it); empty groups disappear. */
export function mapTerms(node: QueryNode | null, map: (term: TermNode) => QueryNode | null): QueryNode | null {
  if (!node) return null;
  switch (node.op) {
    case 'term':
      return map(node);
    case 'not': {
      const child = mapTerms(node.child, map);
      return child ? { op: 'not', child } : null;
    }
    default: {
      const children = node.children.map((child) => mapTerms(child, map)).filter((child): child is QueryNode => child !== null);
      if (children.length === 0) return null;
      if (children.length === 1) return children[0] ?? null;
      return { op: node.op, children };
    }
  }
}
