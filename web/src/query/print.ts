// Writing a query tree back as text (parseQuery(printQuery(x)) gives x back),
// and small text edits for chips.
import type { QueryNode } from '@contracts/query';
import { IMPLIED_CMP } from './parse';
import type { TermToken } from './parse';

type TermNode = Extract<QueryNode, { op: 'term' }>;

function needsQuotes(value: string, field: string | null): boolean {
  if (value === '' || value === 'OR' || value === 'AND' || value === '|') return true;
  if (/[\s()"\\]/.test(value) || value.startsWith('-')) return true;
  // Free text that would read as field:value.
  return field === null && /^[a-z_][a-z0-9_]*:/i.test(value);
}

export function quoteValue(value: string, field: string | null = null, force = false): string {
  return force || needsQuotes(value, field) ? `"${value.replace(/["\\]/g, '\\$&')}"` : value;
}

export function printTerm(term: TermNode): string {
  const value = quoteValue(term.value, term.field, term.quoted);
  if (term.field === null) return value;
  const implied = IMPLIED_CMP[term.field] ?? '=';
  return `${term.field}:${term.cmp === implied ? '' : term.cmp}${value}`;
}

function printNode(node: QueryNode, parent: 'and' | 'or' | 'not' | null): string {
  switch (node.op) {
    case 'term':
      return printTerm(node);
    case 'not':
      return node.child.op === 'term' ? `-${printTerm(node.child)}` : `-(${printNode(node.child, null)})`;
    case 'and': {
      const text = node.children.map((child) => printNode(child, 'and')).join(' ');
      return parent === 'or' ? `(${text})` : text;
    }
    case 'or': {
      const text = node.children.map((child) => printNode(child, 'or')).join(' OR ');
      return parent === 'or' ? `(${text})` : text;
    }
  }
}

export function printQuery(node: QueryNode | null): string {
  return node ? printNode(node, null) : '';
}

/** The text without one of its terms (a chip's remove button). */
export function removeToken(text: string, token: Pick<TermToken, 'start' | 'end'>): string {
  return `${text.slice(0, token.start).trimEnd()} ${text.slice(token.end).trimStart()}`.trim();
}

/** The text with a term added at the end (a filter picked from a menu). */
export function addTerm(text: string, term: TermNode, negated = false): string {
  const printed = `${negated ? '-' : ''}${printTerm(term)}`;
  return text.trim() ? `${text.trimEnd()} ${printed}` : printed;
}
