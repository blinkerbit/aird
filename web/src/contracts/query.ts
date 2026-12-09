// The one query language: a parsed query is this tree. The parser and printer
// live in web/src/query; each section compiles the tree into what its backend
// understands (JMAP filters, Stalwart rules, Aird search parameters).
//
// Text form: from:ana has:attachment -in:trash (subject:"q3 plan" OR tag:work) larger:5MB

export type Comparison = '=' | '<' | '>' | '<=' | '>=';

export type QueryNode =
  | { op: 'and'; children: readonly QueryNode[] }
  | { op: 'or'; children: readonly QueryNode[] }
  | { op: 'not'; child: QueryNode }
  | {
      op: 'term';
      /** Lower-case field name, or null for free text. */
      field: string | null;
      value: string;
      /** The value was written in double quotes (a phrase). */
      quoted: boolean;
      /** For sizes and dates: larger:5MB is '>', before:2026-01-01 is '<'. */
      cmp: Comparison;
    };

/** Fields with the same meaning everywhere. Sections may understand more. */
export const COMMON_FIELDS = [
  'from', 'to', 'cc', 'bcc', 'subject', 'body', 'is', 'has', 'in', 'tag',
  'before', 'after', 'on', 'older_than', 'newer_than', 'larger', 'smaller',
  'header', 'filename', 'type', 'owner', 'with',
] as const;

export type CommonField = (typeof COMMON_FIELDS)[number];

/** Turns a query tree into something a backend understands. */
export interface QueryCompiler<T> {
  id: string;
  /** Fields this compiler handles; others become a "not supported here" hint. */
  fields: readonly string[];
  compile(node: QueryNode): T;
}
