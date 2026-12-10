// Mail rules in the query language: "from:ana has:attachment" becomes the
// conditions of a Stalwart mail rule (x:MailRule), and back, and a rule's
// conditions become a JMAP filter to run it on mail already here.
//
// Stalwart matches a flat list of conditions: all of them, any of them, and
// none of them. So a query compiles when it is terms joined by AND (each may
// be negated: "match none"), with at most one OR group of plain terms ("match
// any"). Shapes checked on Stalwart 1.2.2 (see web/features/mail.yml).
import type { QueryNode } from '@contracts/query';
import { commonFields, parseQuery, parseSize, printQuery } from '@query';
import type { FieldDef } from '@query';
import type { CompileProblem } from './jmap';
import type { JmapFilter } from './jmap';

export type RuleOperator = 'is' | 'contains' | 'matches' | 'domain';
export type TextType = 'From' | 'To' | 'Cc' | 'ToOrCc' | 'Subject' | 'Body' | 'AttachmentName' | 'AttachmentType';
export type Importance = 'high' | 'normal' | 'low';
type TrueSet = Readonly<Record<string, true>>;

export type RuleCondition =
  | { readonly '@type': TextType; readonly operator: RuleOperator; readonly values: TrueSet }
  | { readonly '@type': 'Header'; readonly header: string; readonly operator: RuleOperator; readonly values: TrueSet }
  | { readonly '@type': 'HasAttachment' | 'MailingList' }
  | { readonly '@type': 'Importance'; readonly level: Importance }
  | { readonly '@type': 'SpamScore'; readonly percent: number }
  | { readonly '@type': 'Keyword'; readonly keywords: TrueSet }
  | { readonly '@type': 'SizeOver' | 'SizeUnder'; readonly kilobytes: number };

export interface RuleConditions {
  readonly matchAll: Readonly<Record<string, RuleCondition>>;
  readonly matchAny: Readonly<Record<string, RuleCondition>>;
  readonly matchNone: Readonly<Record<string, RuleCondition>>;
}

export interface RuleActions {
  readonly addKeywords: TrueSet;
  readonly removeKeywords: TrueSet;
  readonly clearKeywords: boolean;
  readonly setImportance: Importance | null;
  readonly redirect: { readonly addresses: TrueSet; readonly keepCopy: boolean } | null;
  readonly reply: { readonly subject: string; readonly textBody: string; readonly htmlBody: string | null; readonly days: number } | null;
  readonly copyTo: TrueSet;
  readonly moveTo: TrueSet;
  readonly discard: boolean;
  readonly reject: { readonly reason: string } | null;
  readonly stopProcessing: boolean;
}

export interface MailRule {
  readonly id: string;
  readonly name: string;
  readonly isEnabled: boolean;
  readonly position: number;
  readonly conditions: RuleConditions;
  readonly actions: RuleActions;
}

export const EMPTY_CONDITIONS: RuleConditions = { matchAll: {}, matchAny: {}, matchNone: {} };

export const EMPTY_ACTIONS: RuleActions = {
  addKeywords: {},
  removeKeywords: {},
  clearKeywords: false,
  setImportance: null,
  redirect: null,
  reply: null,
  copyTo: {},
  moveTo: {},
  discard: false,
  reject: null,
  stopProcessing: false,
};

/** Fields a rule understands (the search box's, less dates and folders, plus spam). */
export const RULE_FIELDS = ['from', 'to', 'cc', 'subject', 'body', 'has', 'is', 'tag', 'larger', 'smaller', 'header', 'list', 'filename', 'type', 'spam'] as const;

/** What the rule box offers (the search box's look, with rule-only choices). */
export const RULE_FIELD_DEFS: readonly FieldDef[] = [
  ...commonFields(['from', 'to', 'cc', 'subject', 'body', 'has', 'is', 'tag', 'larger', 'smaller', 'header', 'filename', 'type'], {
    is: {
      choices: [
        { value: 'important', label: 'mail.query.is.important', icon: 'flag' },
        { value: 'starred', label: 'mail.query.is.starred', icon: 'star' },
      ],
    },
    has: { choices: [{ value: 'attachment', label: 'mail.query.has.attachment', icon: 'paperclip' }] },
  }),
  { name: 'list', label: 'mail.query.field.list', kind: 'text', icon: 'newspaper' },
  { name: 'spam', label: 'mail.query.field.spam', kind: 'text', icon: 'shield-alert', menu: false },
];

export interface RuleContext {
  /** The keyword for a tag name. */
  readonly tag: (name: string) => string;
  /** A tag's name for its keyword (printing). */
  readonly tagName?: (keyword: string) => string;
}

export interface CompiledRule {
  readonly conditions: RuleConditions | null;
  readonly problems: readonly CompileProblem[];
}

type Term = Extract<QueryNode, { op: 'term' }>;

const TEXT_FIELDS: Readonly<Record<string, TextType>> = {
  from: 'From',
  to: 'To',
  cc: 'Cc',
  subject: 'Subject',
  body: 'Body',
  filename: 'AttachmentName',
  type: 'AttachmentType',
};

const one = (value: string): TrueSet => ({ [value]: true });

/**
 * How a typed value matches: "@example.com" is the domain, * and ? are
 * wildcards, and quotes keep words together as one phrase. A phrase is
 * contained, as in search, so the rule files exactly the mail its preview
 * counts and "run on mail already here" moves. ('is' still comes from sender
 * rules and imported Sieve scripts.)
 */
function textMatch(term: Term, address: boolean): { operator: RuleOperator; value: string } {
  const value = term.value.trim();
  if (address && value.startsWith('@') && value.length > 1) return { operator: 'domain', value: value.slice(1).toLowerCase() };
  if (/[*?]/.test(value)) return { operator: 'matches', value };
  return { operator: 'contains', value };
}

class RuleCompiler {
  readonly problems: CompileProblem[] = [];

  constructor(private readonly ctx: RuleContext) {}

  problem(term: Term, reason: CompileProblem['reason']): null {
    this.problems.push({ field: term.field, value: term.value, reason });
    return null;
  }

  term(term: Term): RuleCondition | null {
    const field = term.field ?? 'body';
    const text = TEXT_FIELDS[field];
    if (text) return this.textTerm(term, text, field === 'from' || field === 'to' || field === 'cc');
    switch (field) {
      case 'has':
        return term.value.toLowerCase().startsWith('attach') ? { '@type': 'HasAttachment' } : this.problem(term, 'badValue');
      case 'is':
        return this.isTerm(term);
      case 'tag':
        return { '@type': 'Keyword', keywords: one(this.ctx.tag(term.value)) };
      case 'larger':
      case 'smaller':
        return this.sizeTerm(term, field);
      case 'header':
        return this.headerTerm(term);
      case 'list':
        return listCondition(term.value);
      case 'spam':
        return this.spamTerm(term);
      default:
        return this.problem(term, 'unsupported');
    }
  }

  /** from:, to:, subject: and the other fields that match text. */
  textTerm(term: Term, type: TextType, address: boolean): RuleCondition | null {
    const match = textMatch(term, address);
    return match.value ? { '@type': type, operator: match.operator, values: one(match.value) } : this.problem(term, 'badValue');
  }

  /** is:important, is:starred (or is:flagged). */
  isTerm(term: Term): RuleCondition | null {
    const value = term.value.toLowerCase();
    if (value === 'important') return { '@type': 'Importance', level: 'high' };
    if (value === 'starred' || value === 'flagged') return { '@type': 'Keyword', keywords: one('$flagged') };
    return this.problem(term, 'unsupported');
  }

  /** larger:2MB, smaller:100KB, in whole kilobytes (at least one). */
  sizeTerm(term: Term, field: 'larger' | 'smaller'): RuleCondition | null {
    const bytes = parseSize(term.value);
    if (bytes === null) return this.problem(term, 'badSize');
    const kilobytes = Math.max(1, Math.round(bytes / 1024));
    return { '@type': field === 'larger' ? 'SizeOver' : 'SizeUnder', kilobytes };
  }

  /** header:name=value; both parts are needed. */
  headerTerm(term: Term): RuleCondition | null {
    const at = term.value.indexOf('=');
    const name = (at < 0 ? term.value : term.value.slice(0, at)).trim();
    const value = at < 0 ? '' : term.value.slice(at + 1).trim();
    if (!name || !value) return this.problem(term, 'badValue');
    return { '@type': 'Header', header: name.toLowerCase(), operator: 'contains', values: one(value) };
  }

  /** spam:80, a percentage from 0 to 100. */
  spamTerm(term: Term): RuleCondition | null {
    const percent = Number.parseInt(term.value, 10);
    return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? { '@type': 'SpamScore', percent } : this.problem(term, 'badValue');
  }
}

/** list:* (or list: alone) is any mailing list; list:name one whose List-Id has the name. */
function listCondition(value: string): RuleCondition {
  if (value === '*' || value === '') return { '@type': 'MailingList' };
  return { '@type': 'Header', header: 'list-id', operator: 'contains', values: one(value) };
}

/** A rule's conditions from query text, or what stands in the way. */
export function compileRule(text: string, ctx: RuleContext): CompiledRule {
  const { node } = parseQuery(text, { fields: RULE_FIELDS });
  if (!node) return { conditions: null, problems: [] };
  const compiler = new RuleCompiler(ctx);
  const all: RuleCondition[] = [];
  const any: RuleCondition[] = [];
  const none: RuleCondition[] = [];
  const unsupported = (child: QueryNode) => {
    compiler.problems.push({ field: null, value: printQuery(child), reason: 'unsupported' });
  };
  const add = (list: RuleCondition[], term: Term) => {
    const condition = compiler.term(term);
    if (condition) list.push(condition);
  };
  const orGroup = (group: Extract<QueryNode, { op: 'or' }>) => {
    if (any.length) return unsupported(group);
    for (const child of group.children) {
      if (child.op === 'term') add(any, child);
      else unsupported(child);
    }
    return undefined;
  };
  const top = node.op === 'and' ? node.children : [node];
  for (const child of top) {
    if (child.op === 'term') add(all, child);
    else if (child.op === 'not' && child.child.op === 'term') add(none, child.child);
    else if (child.op === 'or') orGroup(child);
    else unsupported(child);
  }
  if (compiler.problems.length) return { conditions: null, problems: compiler.problems };
  const keyed = (list: readonly RuleCondition[]) => Object.fromEntries(list.map((condition, index) => [String(index), condition]));
  return { conditions: { matchAll: keyed(all), matchAny: keyed(any), matchNone: keyed(none) }, problems: [] };
}

function valueOf(values: TrueSet): string {
  return Object.keys(values)[0] ?? '';
}

const FIELD_OF: Readonly<Record<TextType, string>> = { From: 'from', To: 'to', Cc: 'cc', ToOrCc: 'to', Subject: 'subject', Body: 'body', AttachmentName: 'filename', AttachmentType: 'type' };

/** One condition as query terms (several values: an OR of them). */
function nodeOf(condition: RuleCondition, ctx: RuleContext): QueryNode {
  const term = (field: string | null, value: string, quoted = false): QueryNode => ({ op: 'term', field, value, quoted, cmp: '=' });
  const many = (field: string, values: TrueSet, operator: RuleOperator): QueryNode => {
    const terms = Object.keys(values).map((value) => term(field, operator === 'domain' ? `@${value}` : value, operator === 'is'));
    return terms.length === 1 ? (terms[0] as QueryNode) : { op: 'or', children: terms };
  };
  switch (condition['@type']) {
    case 'Header':
      return condition.header === 'list-id' ? term('list', valueOf(condition.values)) : term('header', `${condition.header}=${valueOf(condition.values)}`, condition.operator === 'is');
    case 'HasAttachment':
      return term('has', 'attachment');
    case 'MailingList':
      return term('list', '*');
    case 'Importance':
      return term('is', 'important');
    case 'SpamScore':
      return term('spam', String(condition.percent));
    case 'Keyword': {
      const keyword = Object.keys(condition.keywords)[0] ?? '';
      return keyword === '$flagged' ? term('is', 'starred') : term('tag', ctx.tagName?.(keyword) ?? keyword);
    }
    case 'SizeOver':
      return term('larger', `${condition.kilobytes}KB`);
    case 'SizeUnder':
      return term('smaller', `${condition.kilobytes}KB`);
    default: {
      if (condition['@type'] === 'ToOrCc') return { op: 'or', children: [many('to', condition.values, condition.operator), many('cc', condition.values, condition.operator)] };
      return many(FIELD_OF[condition['@type']], condition.values, condition.operator);
    }
  }
}

/** The conditions as query text, for editing. */
export function ruleText(conditions: RuleConditions, ctx: RuleContext): string {
  const all = Object.values(conditions.matchAll).map((condition) => nodeOf(condition, ctx));
  const none = Object.values(conditions.matchNone).map((condition): QueryNode => ({ op: 'not', child: nodeOf(condition, ctx) }));
  const anyList = Object.values(conditions.matchAny).map((condition) => nodeOf(condition, ctx));
  const any: QueryNode[] = anyList.length > 1 ? [{ op: 'or', children: anyList }] : anyList;
  const children = [...all, ...any, ...none];
  if (!children.length) return '';
  return printQuery(children.length === 1 ? (children[0] as QueryNode) : { op: 'and', children });
}

/** A JMAP filter for mail a rule would have matched (to run it on mail already here). Null: it can't be searched for. */
export function ruleFilter(conditions: RuleConditions): JmapFilter | null {
  const filterOf = (condition: RuleCondition): JmapFilter | null => {
    switch (condition['@type']) {
      case 'From':
      case 'To':
      case 'Cc':
      case 'Subject':
      case 'Body': {
        const key = condition['@type'].toLowerCase();
        const parts = Object.keys(condition.values).map((value): JmapFilter => ({ [key]: condition.operator === 'domain' ? `@${value}` : value.replace(/[*?]/g, ' ').trim() }));
        return parts.length === 1 ? (parts[0] ?? null) : { operator: 'OR', conditions: parts };
      }
      case 'ToOrCc': {
        const parts = Object.keys(condition.values).flatMap((value): JmapFilter[] => [{ to: value }, { cc: value }]);
        return { operator: 'OR', conditions: parts };
      }
      case 'Header':
        return { header: [condition.header, valueOf(condition.values)] };
      case 'MailingList':
        return { header: ['List-Id'] };
      case 'HasAttachment':
        return { hasAttachment: true };
      case 'AttachmentName':
        return { attachmentName: valueOf(condition.values) };
      case 'AttachmentType':
        return { attachmentType: valueOf(condition.values) };
      case 'Keyword':
        return { hasKeyword: Object.keys(condition.keywords)[0] ?? '' };
      case 'SizeOver':
        return { minSize: condition.kilobytes * 1024 };
      case 'SizeUnder':
        return { maxSize: condition.kilobytes * 1024 };
      default:
        return null; // importance and spam score aren't searchable
    }
  };
  const list = (record: Readonly<Record<string, RuleCondition>>) => Object.values(record).map(filterOf);
  const all = list(conditions.matchAll);
  const any = list(conditions.matchAny);
  const none = list(conditions.matchNone);
  if ([...all, ...any, ...none].some((filter) => filter === null)) return null;
  const parts: JmapFilter[] = [...(all as JmapFilter[])];
  if (any.length) parts.push({ operator: 'OR', conditions: any as JmapFilter[] });
  if (none.length) parts.push({ operator: 'NOT', conditions: none as JmapFilter[] });
  if (!parts.length) return {}; // no conditions: every message
  return parts.length === 1 ? (parts[0] ?? null) : { operator: 'AND', conditions: parts };
}
