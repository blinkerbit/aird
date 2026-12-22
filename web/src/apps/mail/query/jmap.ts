// The query language compiled to a JMAP Email filter (RFC 8621 FilterOperator
// and FilterCondition, plus Stalwart's sent-date conditions). Terms the server
// can't search come back as problems, so the search box can say so instead of
// silently matching everything.
import type { QueryCompiler, QueryNode } from '@contracts/query';
import { addDays, localTimeZone, toInstant, todayIn } from '@lib/time';
import type { PlainDate } from '@lib/time';
import { ageStart, parseAge, parseQuery, parseQueryDate, parseSize, termsOf } from '@query';
import { KEYWORD } from '../data/types';
import { MAIL_FIELD_NAMES } from './fields';

type Term = Extract<QueryNode, { op: 'term' }>;

export type JmapCondition = Readonly<Record<string, unknown>>;
export type JmapFilter = JmapCondition | { readonly operator: 'AND' | 'OR' | 'NOT'; readonly conditions: readonly JmapFilter[] };

export interface MailQueryContext {
  /** A folder's id from what was typed after in: (a name, a path, a role or an id); null when unknown. */
  readonly mailbox: (name: string) => string | null;
  /** The keyword for a tag name (tags are keywords on mail). */
  readonly tag: (name: string) => string;
  /** Every tag's keyword, for has:notags (mail with none of them). */
  readonly tagKeywords?: readonly string[];
  readonly timeZone?: string;
  readonly today?: PlainDate;
  /** My addresses, for is:mentioned (the X-Aird-Mentions header Aird writes); asked only then. */
  readonly me?: () => readonly string[];
  /** The server refused the header search: is:mentioned uses the keyword Aird's server sets for me. */
  readonly mentionsByKeyword?: boolean;
}

/** is: values meaning "mail that @mentions me". */
export const MENTION_VALUES: ReadonlySet<string> = new Set(['mentioned', 'mentionsme', 'mentions', 'mention']);
/** The keyword Aird's server puts on mail that @mentions you, in your own mailbox (aird/next/mail/autotags.py). */
export const MENTIONS_KEYWORD = '$aird-mentions-me';

/**
 * Mail that @mentions me: the X-Aird-Mentions header naming one of my
 * addresses (JMAP's header condition: the header contains the text), or
 * the server's keyword. JMAP's text search doesn't look in other headers,
 * so when the server refuses the header condition only the keyword is left.
 */
export function mentionsFilter(me: readonly string[] | undefined, byKeyword = false): JmapFilter {
  const keyword: JmapFilter = { hasKeyword: MENTIONS_KEYWORD };
  const addresses = [...new Set((me ?? []).map((address) => address.trim().toLowerCase()).filter(Boolean))];
  if (byKeyword || !addresses.length) return keyword;
  return { operator: 'OR', conditions: [...addresses.map((address): JmapFilter => ({ header: ['X-Aird-Mentions', address] })), keyword] };
}

/** has: values meaning "none of my tags" (Gmail's spelling included). */
const NO_TAGS = new Set(['notags', 'notag', 'nouserlabels', 'nolabels']);

/**
 * The search names a folder (in:work, in:trash, in:anywhere) outside a "not":
 * then it decides where to look, and the usual "not in Junk or Trash" scope
 * steps aside (in:trash finds mail in Trash). A folder that isn't there
 * (a problem when compiled) decides nothing.
 */
export function mentionsFolder(node: QueryNode | null, problems: readonly CompileProblem[] = []): boolean {
  if (problems.some((problem) => problem.reason === 'unknownFolder')) return false;
  return termsOf(node).some(({ term, negated }) => term.field === 'in' && !negated);
}

/** mentionsFolder() for typed text. */
export function namesFolder(text: string): boolean {
  return mentionsFolder(parseQuery(text, { fields: MAIL_FIELD_NAMES }).node);
}

export type ProblemReason = 'unknownFolder' | 'badDate' | 'badSize' | 'badValue' | 'unsupported';

export interface CompileProblem {
  readonly field: string | null;
  readonly value: string;
  readonly reason: ProblemReason;
}

export interface CompiledMailQuery {
  readonly filter: JmapFilter | null;
  readonly problems: readonly CompileProblem[];
}

const IS_KEYWORD: Readonly<Record<string, readonly [keyword: string, present: boolean]>> = {
  unread: [KEYWORD.seen, false],
  read: [KEYWORD.seen, true],
  seen: [KEYWORD.seen, true],
  starred: [KEYWORD.flagged, true],
  flagged: [KEYWORD.flagged, true],
  pinned: [KEYWORD.pinned, true],
  answered: [KEYWORD.answered, true],
  replied: [KEYWORD.answered, true],
  forwarded: [KEYWORD.forwarded, true],
  draft: [KEYWORD.draft, true],
  important: [KEYWORD.important, true],
  muted: [KEYWORD.muted, true],
};

/** "Q3 plan" searched as a phrase; words and word* as typed. */
const textValue = (term: Term): string => (term.quoted ? `"${term.value}"` : term.value);

class Compiler {
  readonly problems: CompileProblem[] = [];
  readonly #zone: string;
  readonly #today: PlainDate;

  constructor(private readonly ctx: MailQueryContext) {
    this.#zone = ctx.timeZone ?? localTimeZone();
    this.#today = ctx.today ?? todayIn(this.#zone);
  }

  node(node: QueryNode): JmapFilter | null {
    switch (node.op) {
      case 'term':
        return this.term(node);
      case 'not': {
        const child = this.node(node.child);
        return child ? { operator: 'NOT', conditions: [child] } : null;
      }
      default: {
        const parts = node.children.map((child) => this.node(child)).filter((part): part is JmapFilter => part !== null);
        if (parts.length === 0) return null;
        if (parts.length === 1) return parts[0] ?? null;
        return { operator: node.op === 'and' ? 'AND' : 'OR', conditions: parts };
      }
    }
  }

  #problem(term: Term, reason: ProblemReason): null {
    this.problems.push({ field: term.field, value: term.value, reason });
    return null;
  }

  /** Midnight starting a day, in the person's zone, as JMAP's UTCDate. */
  #dayStart(date: PlainDate): string {
    return new Date(toInstant(date, { hour: 0, minute: 0 }, this.#zone)).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  #date(term: Term, before: string, after: string): JmapFilter | null {
    const day = parseQueryDate(term.value, this.#today);
    if (!day) return this.#problem(term, 'badDate');
    const start = this.#dayStart(day);
    const next = this.#dayStart(addDays(day, 1));
    switch (term.field === 'on' ? '=' : term.cmp) {
      case '<':
        return { [before]: start };
      case '<=':
        return { [before]: next };
      case '>':
        return { [after]: next };
      case '>=':
        return { [after]: start };
      default:
        return { operator: 'AND', conditions: [{ [after]: start }, { [before]: next }] };
    }
  }

  #age(term: Term): JmapFilter | null {
    const age = parseAge(term.value);
    if (!age) return this.#problem(term, 'badDate');
    const start = this.#dayStart(ageStart(age, this.#today));
    return term.field === 'older_than' ? { before: start } : { after: start };
  }

  #size(term: Term): JmapFilter | null {
    const size = parseSize(term.value);
    if (size === null) return this.#problem(term, 'badSize');
    const smaller = term.field === 'smaller' ? term.cmp !== '>' && term.cmp !== '>=' : term.cmp === '<' || term.cmp === '<=';
    return smaller ? { maxSize: size } : { minSize: size };
  }

  #is(term: Term): JmapFilter | null {
    if (MENTION_VALUES.has(term.value.toLowerCase())) return mentionsFilter(this.ctx.me?.(), this.ctx.mentionsByKeyword);
    const found = IS_KEYWORD[term.value.toLowerCase()];
    if (!found) return this.#problem(term, 'badValue');
    const [keyword, present] = found;
    return present ? { hasKeyword: keyword } : { notKeyword: keyword };
  }

  #header(term: Term): JmapFilter | null {
    const at = term.value.indexOf('=');
    const name = (at < 0 ? term.value : term.value.slice(0, at)).trim();
    if (!name) return this.#problem(term, 'badValue');
    return { header: at < 0 ? [name] : [name, term.value.slice(at + 1)] };
  }

  #has(term: Term): JmapFilter | null {
    const value = term.value.toLowerCase();
    if (value.startsWith('attach')) return { hasAttachment: true };
    if (!NO_TAGS.has(value)) return this.#problem(term, 'badValue');
    const keywords = this.ctx.tagKeywords ?? [];
    if (!keywords.length) return null;
    const any: JmapFilter = keywords.length === 1 ? { hasKeyword: keywords[0] } : { operator: 'OR', conditions: keywords.map((keyword) => ({ hasKeyword: keyword })) };
    return { operator: 'NOT', conditions: [any] };
  }

  #in(term: Term): JmapFilter | null {
    const value = term.value.toLowerCase();
    if (value === 'anywhere' || value === 'all') return null;
    const id = this.ctx.mailbox(term.value);
    return id ? { inMailbox: id } : this.#problem(term, 'unknownFolder');
  }

  term(term: Term): JmapFilter | null {
    switch (term.field) {
      case null:
        return term.value ? { text: textValue(term) } : null;
      case 'from':
      case 'to':
      case 'cc':
      case 'bcc':
      case 'subject':
      case 'body':
        return { [term.field]: textValue(term) };
      case 'is':
        return this.#is(term);
      case 'has':
        return this.#has(term);
      case 'in':
        return this.#in(term);
      case 'tag':
        return { hasKeyword: this.ctx.tag(term.value) };
      case 'before':
      case 'after':
      case 'on':
        return this.#date(term, 'before', 'after');
      case 'sent_before':
        return this.#date({ ...term, cmp: '<' }, 'sentBefore', 'sentAfter');
      case 'sent_after':
        return this.#date({ ...term, cmp: '>=' }, 'sentBefore', 'sentAfter');
      case 'older_than':
      case 'newer_than':
        return this.#age(term);
      case 'larger':
      case 'smaller':
        return this.#size(term);
      case 'header':
        return this.#header(term);
      case 'list':
        return { header: ['List-Id', term.value] };
      case 'deliveredto':
        return { header: ['Delivered-To', term.value] };
      default:
        return this.#problem(term, 'unsupported');
    }
  }
}

export function compileMailQuery(node: QueryNode | null, ctx: MailQueryContext): CompiledMailQuery {
  if (!node) return { filter: null, problems: [] };
  const compiler = new Compiler(ctx);
  return { filter: compiler.node(node), problems: compiler.problems };
}

/** Parse and compile typed text with Mail's fields. */
export function compileMailText(text: string, ctx: MailQueryContext): CompiledMailQuery & { readonly node: QueryNode | null } {
  const { node } = parseQuery(text, { fields: MAIL_FIELD_NAMES });
  return { node, ...compileMailQuery(node, ctx) };
}

/** Both sides of a filter joined with AND (either may be absent). */
export function andFilters(...filters: readonly (JmapFilter | null | undefined)[]): JmapFilter | null {
  const parts = filters.filter((filter): filter is JmapFilter => !!filter);
  if (parts.length <= 1) return parts[0] ?? null;
  return { operator: 'AND', conditions: parts };
}

/** For QueryCompiler users (rules, saved searches): compile with a context. */
export function jmapCompiler(ctx: MailQueryContext): QueryCompiler<CompiledMailQuery> {
  return { id: 'mail.jmap', fields: MAIL_FIELD_NAMES, compile: (node) => compileMailQuery(node, ctx) };
}
