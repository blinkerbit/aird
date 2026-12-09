// The one query language, read and written:
//
//   from:ana has:attachment -in:trash (subject:"q3 plan" OR tag:work) larger:5MB
//
// Words next to each other must all match; OR (capitals) or | between two
// parts means either (it binds tighter, as in Gmail: a OR b c is (a OR b) c);
// a leading - means not, on a part or a bracketed group; "double quotes" make
// a phrase. field:value narrows to a field; field:>value, :>=, :<, :<= compare,
// and some fields compare by themselves (larger:5MB means more than 5 MB).
// Unknown field names stay plain text, so pasted URLs and times still search.
import { COMMON_FIELDS } from '@contracts/query';
import type { Comparison, QueryNode } from '@contracts/query';

type TermNode = Extract<QueryNode, { op: 'term' }>;

export interface TermToken {
  readonly kind: 'term';
  /** Where it is in the text, [start, end), with its '-' and field. */
  readonly start: number;
  readonly end: number;
  readonly negated: boolean;
  readonly field: string | null;
  readonly value: string;
  readonly quoted: boolean;
  readonly cmp: Comparison;
  /** Where the value starts (after field, colon and comparison). */
  readonly valueStart: number;
}

export interface MarkToken {
  readonly kind: 'or' | 'and' | 'open' | 'close';
  readonly start: number;
  readonly end: number;
  /** For 'open': -( negates the group. */
  readonly negated: boolean;
}

export type Token = TermToken | MarkToken;

export type ProblemKind = 'unclosed' | 'unopened' | 'dangling-or';

export interface ParseResult {
  /** The query, or null when nothing in it constrains anything. */
  readonly node: QueryNode | null;
  readonly tokens: readonly Token[];
  /** What didn't add up; the tree is still the best reading of the text. */
  readonly problems: readonly { readonly kind: ProblemKind; readonly at: number }[];
}

export interface ParseOptions {
  /** Field names read as field:value. Default: the common fields. */
  readonly fields?: Iterable<string>;
}

/** The comparison a field means by itself. */
export const IMPLIED_CMP: Readonly<Record<string, Comparison>> = {
  larger: '>',
  smaller: '<',
  before: '<',
  after: '>=',
  older_than: '<',
  newer_than: '>',
};

const FIELD = /^([a-z_][a-z0-9_]*):/i;
const CMP = /^(>=|<=|>|<|=)/;

function isSpace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

/** A "quoted" run starting at `at` (on the quote): its text and where it ends. */
function readQuoted(text: string, at: number): { value: string; end: number } {
  let value = '';
  let index = at + 1;
  while (index < text.length && text[index] !== '"') {
    if (text[index] === '\\' && index + 1 < text.length) index += 1;
    value += text[index];
    index += 1;
  }
  return { value, end: Math.min(text.length, index + 1) };
}

/** A bare word from `at`: up to a space or bracket. */
function readWord(text: string, at: number): number {
  let index = at;
  while (index < text.length && !isSpace(text[index]) && text[index] !== '(' && text[index] !== ')') index += 1;
  return index;
}

function readTerm(text: string, start: number, fields: ReadonlySet<string>): TermToken {
  const negated = text[start] === '-' && start + 1 < text.length && !isSpace(text[start + 1]);
  let at = negated ? start + 1 : start;
  const head = FIELD.exec(text.slice(at));
  const field = head?.[1]?.toLowerCase() ?? null;
  let fieldName: string | null = null;
  let cmp: Comparison = '=';
  if (head && field && fields.has(field)) {
    fieldName = field;
    at += head[0].length;
    const comparison = CMP.exec(text.slice(at));
    if (comparison?.[1]) {
      cmp = comparison[1] as Comparison;
      at += comparison[1].length;
    } else {
      cmp = IMPLIED_CMP[field] ?? '=';
    }
  }
  const valueStart = at;
  if (text[at] === '"') {
    const { value, end } = readQuoted(text, at);
    return { kind: 'term', start, end, negated, field: fieldName, value, quoted: true, cmp, valueStart };
  }
  const end = readWord(text, at);
  return { kind: 'term', start, end, negated, field: fieldName, value: text.slice(at, end), quoted: false, cmp, valueStart };
}

/** A bracket, -( or a connective at `at`, or null. */
function readMark(text: string, at: number): MarkToken | null {
  const char = text[at];
  if (char === '(' || (char === '-' && text[at + 1] === '(')) {
    const negated = char === '-';
    return { kind: 'open', start: at, end: at + (negated ? 2 : 1), negated };
  }
  if (char === ')') return { kind: 'close', start: at, end: at + 1, negated: false };
  const end = readWord(text, at);
  const word = text.slice(at, end);
  if (word === 'OR' || word === '|') return { kind: 'or', start: at, end, negated: false };
  if (word === 'AND') return { kind: 'and', start: at, end, negated: false };
  return null;
}

export function tokenize(text: string, options: ParseOptions = {}): Token[] {
  const fields = new Set(options.fields ?? COMMON_FIELDS);
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    if (isSpace(text[at])) {
      at += 1;
      continue;
    }
    const token = readMark(text, at) ?? readTerm(text, at, fields);
    tokens.push(token);
    at = Math.max(token.end, at + 1);
  }
  return tokens;
}

function combine(op: 'and' | 'or', parts: readonly QueryNode[]): QueryNode | null {
  const flat = parts.flatMap((part) => (part.op === op ? part.children : [part]));
  if (flat.length === 0) return null;
  if (flat.length === 1) return flat[0] ?? null;
  return { op, children: flat };
}

function termNode(token: TermToken): QueryNode {
  const node: TermNode = { op: 'term', field: token.field, value: token.value, quoted: token.quoted, cmp: token.cmp };
  return token.negated ? { op: 'not', child: node } : node;
}

class Parser {
  #at = 0;
  readonly problems: { kind: ProblemKind; at: number }[] = [];

  constructor(private readonly tokens: readonly Token[]) {}

  /** Parts side by side, up to a ')' when inside brackets. */
  all(inside: boolean): QueryNode | null {
    const parts: QueryNode[] = [];
    while (this.#at < this.tokens.length) {
      const token = this.tokens[this.#at];
      if (token?.kind === 'close') {
        if (inside) return combine('and', parts);
        this.problems.push({ kind: 'unopened', at: token.start });
        this.#at += 1;
        continue;
      }
      const part = this.either();
      if (part) parts.push(part);
    }
    return combine('and', parts);
  }

  /** a OR b OR c */
  either(): QueryNode | null {
    const parts: QueryNode[] = [];
    const first = this.one();
    if (first) parts.push(first);
    while (this.tokens[this.#at]?.kind === 'or') {
      const or = this.tokens[this.#at];
      this.#at += 1;
      const next = this.one();
      if (!first || !next) this.problems.push({ kind: 'dangling-or', at: or?.start ?? 0 });
      if (next) parts.push(next);
    }
    return combine('or', parts);
  }

  /** A term, or a bracketed group. */
  one(): QueryNode | null {
    const token = this.tokens[this.#at];
    if (!token || token.kind === 'close' || token.kind === 'or') return null;
    this.#at += 1;
    if (token.kind === 'and') return null;
    if (token.kind === 'term') return token.value === '' && !token.quoted ? null : termNode(token);
    const inner = this.all(true);
    if (this.tokens[this.#at]?.kind === 'close') this.#at += 1;
    else this.problems.push({ kind: 'unclosed', at: token.start });
    if (!inner) return null;
    return token.negated ? { op: 'not', child: inner } : inner;
  }
}

export function parseQuery(text: string, options: ParseOptions = {}): ParseResult {
  const tokens = tokenize(text, options);
  const parser = new Parser(tokens);
  const node = parser.all(false);
  return { node, tokens, problems: parser.problems };
}
