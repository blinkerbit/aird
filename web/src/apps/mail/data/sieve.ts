// Reading another mail app's Sieve script once, to bring its filters over as
// mail rules. It understands the common shapes (if / elsif with header,
// address, size and exists tests, allof / anyof / not, and fileinto,
// redirect, discard, reject, addflag, stop); anything else is listed as
// skipped, never guessed.
import { EMPTY_ACTIONS, type MailRule, type RuleActions, type RuleCondition, type RuleOperator } from '../query/rules';

type Token = { kind: 'word' | 'tag' | 'string' | 'number' | 'punct'; value: string };

export interface ImportResult {
  readonly rules: readonly Omit<MailRule, 'id'>[];
  /** Pieces of the script that had no rule equivalent. */
  readonly skipped: readonly string[];
}

/** A fileinto folder name as a folder id (null: unknown). */
type FolderLookup = (name: string) => string | null;

// ── Tokens ──────────────────────────────────────────────────────────────────

/** What one scanner read: a token (comments and spaces give none), and where reading goes on. */
interface Scan {
  readonly token?: Token;
  readonly next: number;
}

/** Reads one kind of token at `at`; null when the script holds something else there. */
type Scanner = (script: string, at: number) => Scan | null;

// Sticky: they match only where they are asked to (see matchAt).
const TAG = /:[A-Za-z_][\w-]*/y;
const NUMBER = /\d+[KMG]?/iy;
const WORD = /[A-Za-z_][\w.]*/y;

/** The text a sticky pattern matches right at `at`, or null. */
function matchAt(pattern: RegExp, script: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(script)?.[0] ?? null;
}

const whitespace: Scanner = (script, at) => (/\s/.test(script[at] ?? '') ? { next: at + 1 } : null);

/** # comment, to the end of the line. */
const lineComment: Scanner = (script, at) => {
  if (script[at] !== '#') return null;
  const end = script.indexOf('\n', at);
  return { next: end < 0 ? script.length : end };
};

const blockComment: Scanner = (script, at) => {
  if (!script.startsWith('/*', at)) return null;
  const end = script.indexOf('*/', at + 2);
  return { next: end < 0 ? script.length : end + 2 };
};

/** "A string", where a backslash takes the next character as it is. */
const quotedString: Scanner = (script, at) => {
  if (script[at] !== '"') return null;
  let value = '';
  let next = at + 1;
  while (next < script.length && script[next] !== '"') {
    if (script[next] === '\\' && next + 1 < script.length) next += 1;
    value += script[next];
    next += 1;
  }
  return { token: { kind: 'string', value }, next: next + 1 };
};

/** text: and the lines after it, up to a line holding a single dot ("..": a line starting with a dot). */
const multilineString: Scanner = (script, at) => {
  if (!script.startsWith('text:', at)) return null;
  const newline = script.indexOf('\n', at);
  // Nothing after "text:": an empty string (never search from the start again).
  if (newline < 0) return { token: { kind: 'string', value: '' }, next: script.length };
  const lines: string[] = [];
  let next = newline + 1;
  while (next < script.length) {
    const eol = script.indexOf('\n', next);
    const raw = eol < 0 ? script.slice(next) : script.slice(next, eol);
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    next = eol < 0 ? script.length : eol + 1;
    if (line === '.') return { token: { kind: 'string', value: lines.join('\n') }, next };
    lines.push(line.startsWith('..') ? line.slice(1) : line);
  }
  return { token: { kind: 'string', value: lines.join('\n') }, next: script.length };
};

/** :tag, in lower case (a colon with no name is an empty tag). */
const tagToken: Scanner = (script, at) => {
  if (script[at] !== ':') return null;
  const text = matchAt(TAG, script, at) ?? ':';
  return { token: { kind: 'tag', value: text.slice(1).toLowerCase() }, next: at + text.length };
};

/** 100, 10K, 2M, 1G. */
const numberToken: Scanner = (script, at) => {
  const text = matchAt(NUMBER, script, at);
  return text ? { token: { kind: 'number', value: text }, next: at + text.length } : null;
};

/** A command or test name, in lower case. */
const wordToken: Scanner = (script, at) => {
  const text = matchAt(WORD, script, at);
  return text ? { token: { kind: 'word', value: text.toLowerCase() }, next: at + text.length } : null;
};

/** Tried in this order: "text:" has to win over the word "text". */
const SCANNERS: readonly Scanner[] = [whitespace, lineComment, blockComment, quotedString, multilineString, tagToken, numberToken, wordToken];

/** What is at `at`: the first scanner that reads it, else one character of punctuation. */
function scanAt(script: string, at: number): Scan {
  for (const scanner of SCANNERS) {
    const scan = scanner(script, at);
    if (scan) return scan;
  }
  return { token: { kind: 'punct', value: script[at] ?? '' }, next: at + 1 };
}

function tokenize(script: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < script.length) {
    const scan = scanAt(script, at);
    if (scan.token) tokens.push(scan.token);
    at = scan.next;
  }
  return tokens;
}

// ── Reading tests and commands ──────────────────────────────────────────────

interface Test {
  readonly kind: 'all' | 'any' | 'not' | 'one' | 'true' | 'unknown';
  readonly children?: readonly Test[];
  readonly condition?: RuleCondition;
  readonly text?: string;
}

/** One action command: its name, :tags and string arguments. */
interface Command {
  readonly name: string;
  readonly tags: readonly string[];
  readonly args: readonly string[];
}

class Reader {
  at = 0;
  readonly skipped: string[] = [];
  constructor(private readonly tokens: readonly Token[]) {}

  peek(): Token | undefined {
    return this.tokens[this.at];
  }

  next(): Token | undefined {
    const token = this.tokens[this.at];
    this.at += 1;
    return token;
  }

  is(kind: Token['kind'], value?: string): boolean {
    const token = this.peek();
    return !!token && token.kind === kind && (value === undefined || token.value === value);
  }

  /** The next token is one of these punctuation marks. */
  isPunct(...marks: readonly string[]): boolean {
    const token = this.peek();
    return token?.kind === 'punct' && marks.includes(token.value);
  }

  /** The next token is one of these words. */
  isWord(...words: readonly string[]): boolean {
    const token = this.peek();
    return token?.kind === 'word' && words.includes(token.value);
  }

  /** A string or a [list] of strings comes next. */
  atStrings(): boolean {
    return this.is('string') || this.isPunct('[');
  }

  /** A string or a [list] of strings. */
  strings(): string[] {
    if (this.is('string')) return [this.next()?.value ?? ''];
    if (!this.is('punct', '[')) return [];
    this.next();
    const out: string[] = [];
    while (this.peek() && !this.is('punct', ']')) {
      const token = this.next();
      if (token?.kind === 'string') out.push(token.value);
    }
    this.next();
    return out;
  }

  /** Skip to the end of the current command (; or a block). */
  skipCommand(): void {
    let depth = 0;
    while (this.peek()) {
      const token = this.next();
      if (token?.kind === 'punct' && token.value === '{') depth += 1;
      if (token?.kind === 'punct' && token.value === '}') {
        depth -= 1;
        if (depth <= 0) return;
      }
      if (depth === 0 && token?.kind === 'punct' && token.value === ';') return;
    }
  }

  test(): Test {
    const word = this.next();
    if (word?.kind !== 'word') return { kind: 'unknown', text: word?.value ?? '' };
    switch (word.value) {
      case 'true':
        return { kind: 'true' };
      case 'not':
        return { kind: 'not', children: [this.test()] };
      case 'allof':
        return { kind: 'all', children: this.testList() };
      case 'anyof':
        return { kind: 'any', children: this.testList() };
      default:
        return this.singleTest(word.value);
    }
  }

  /** The (test, test, …) of allof and anyof. */
  testList(): Test[] {
    const children: Test[] = [];
    if (this.isPunct('(')) this.next();
    while (this.peek() && !this.isPunct(')')) {
      children.push(this.test());
      if (this.isPunct(',')) this.next();
    }
    this.next();
    return children;
  }

  /** A test such as header :contains "subject" "x": its tags, size and strings, up to its block or the next test. */
  singleTest(name: string): Test {
    const tags: string[] = [];
    // The tags as written, with their own arguments (":count ge"), for the skipped list.
    const written: string[] = [];
    const args: string[][] = [];
    let size: string | null = null;
    while (this.peek() && !this.isPunct('{', ',', ')')) {
      if (this.is('tag')) this.tagWithArgument(tags, written);
      else if (this.is('number')) size = this.next()?.value ?? null;
      else if (this.atStrings()) args.push(this.strings());
      else this.next();
    }
    const condition = conditionOf(name, tags, args, size);
    const text = testText(name, written, args);
    return condition ? { kind: 'one', condition, text } : { kind: 'one', text };
  }

  /** A test's :tag; :comparator, :value and :count also take the string after them (not a header list). */
  tagWithArgument(tags: string[], written: string[]): void {
    const tag = this.next()?.value ?? '';
    tags.push(tag);
    const own = TAGS_WITH_ARGUMENT.has(tag) && this.atStrings() ? this.strings() : [];
    written.push([tag, ...own].join(' '));
  }

  /** An action command, through its semicolon. Null for anything but a word (that token is passed over). */
  command(): Command | null {
    const word = this.next();
    if (word?.kind !== 'word') return null;
    const tags: string[] = [];
    const args: string[] = [];
    while (this.peek() && !this.isPunct(';', '}')) {
      if (this.is('tag')) tags.push(this.next()?.value ?? '');
      else if (this.atStrings()) args.push(...this.strings());
      else this.next();
    }
    if (this.isPunct(';')) this.next();
    return { name: word.value, tags, args };
  }
}

// ── Tests as rule conditions ────────────────────────────────────────────────

/** A test as the list of skipped pieces shows it: "header :regex subject x". */
function testText(name: string, tags: readonly string[], args: readonly (readonly string[])[]): string {
  // tags: as written, each with its own argument if it has one.
  const tagText = tags.map((tag) => `:${tag}`).join(' ');
  const argText = args.map((list) => list.join('|')).join(' ');
  return `${name} ${tagText} ${argText}`.trim();
}

/** The match type: :is or :matches, else :contains (Sieve's default is :is, but contains is what people mean). */
function operatorOf(tags: readonly string[]): RuleOperator {
  if (tags.includes('is')) return 'is';
  if (tags.includes('matches')) return 'matches';
  return 'contains';
}

const trueSet = (list: readonly string[]) => Object.fromEntries(list.map((value) => [value, true as const]));

/** Kilobytes in a K, M or G; a number with no unit is in bytes. */
const KILOBYTES: Readonly<Record<string, number>> = { k: 1, m: 1024, g: 1024 * 1024 };

/** size :over / :under 100K. */
function sizeCondition(tags: readonly string[], size: string): RuleCondition | undefined {
  const match = /^(\d+)([KMG]?)$/i.exec(size);
  const kilobytes = match ? Math.max(1, Math.round(Number(match[1]) * (KILOBYTES[(match[2] ?? '').toLowerCase()] ?? 1 / 1024))) : 0;
  if (!kilobytes) return undefined;
  return { '@type': tags.includes('under') ? 'SizeUnder' : 'SizeOver', kilobytes };
}

/** Tags followed by an argument of their own. */
const TAGS_WITH_ARGUMENT: ReadonlySet<string> = new Set(['comparator', 'value', 'count']);

/** Headers with a condition of their own (to and cc together: either). */
const HEADER_TYPES: Readonly<Record<string, RuleCondition['@type']>> = { from: 'From', to: 'To', cc: 'Cc', 'to,cc': 'ToOrCc', 'cc,to': 'ToOrCc', subject: 'Subject' };

/** address and header tests: From, To, Cc and Subject, or any other single header. */
function headerCondition(name: string, tags: readonly string[], headers: readonly string[], keys: readonly string[]): RuleCondition | undefined {
  const lower = headers.map((header) => header.toLowerCase());
  const kind = lower.join(',');
  // Own keys only: a header named "constructor" is just a header.
  const type = kind && Object.hasOwn(HEADER_TYPES, kind) ? HEADER_TYPES[kind] : undefined;
  const operator = operatorOf(tags);
  // Only an address test can look at the domain alone.
  if (type && type !== 'Subject' && name === 'address') return { '@type': type as 'From', operator: tags.includes('domain') ? 'domain' : operator, values: trueSet(keys) };
  if (type) return { '@type': type as 'From', operator, values: trueSet(keys) };
  if (lower.length === 1 && lower[0]) return { '@type': 'Header', header: lower[0], operator, values: trueSet(keys) };
  return undefined;
}

/** The rule condition a test stands for, if a rule has one. */
function conditionOf(name: string, tags: readonly string[], args: readonly (readonly string[])[], size: string | null): RuleCondition | undefined {
  if (name === 'size' && size) return sizeCondition(tags, size);
  // Rules match no regular expressions, counts or compared values.
  if (tags.includes('regex') || tags.includes('count') || tags.includes('value')) return undefined;
  const [headers = [], keys = []] = args;
  if (name === 'address' || name === 'header') return headerCondition(name, tags, headers, keys);
  if (name === 'exists' && headers.some((header) => header.toLowerCase() === 'list-id')) return { '@type': 'MailingList' };
  if (name === 'body' && keys.length === 0 && headers.length) return { '@type': 'Body', operator: operatorOf(tags), values: trueSet(headers) };
  return undefined;
}

/** Conditions as a rule holds them: all of these, any of these, none of these. */
interface Flat {
  readonly all: RuleCondition[];
  readonly any: RuleCondition[];
  readonly none: RuleCondition[];
}

/** The condition of a plain test (not a group). */
const plainCondition = (test: Test | undefined): RuleCondition | null => (test?.kind === 'one' ? (test.condition ?? null) : null);

/** A test as rule conditions, or null when a rule can't hold its shape. */
function flatten(test: Test): Flat | null {
  switch (test.kind) {
    case 'true':
      return { all: [], any: [], none: [] };
    case 'one':
      return test.condition ? { all: [test.condition], any: [], none: [] } : null;
    case 'not': {
      // "None of" is a flat list: only a plain test can be negated.
      const condition = plainCondition(test.children?.[0]);
      return condition ? { all: [], any: [], none: [condition] } : null;
    }
    case 'any':
      return flattenAny(test.children ?? []);
    case 'all':
      return flattenAll(test.children ?? []);
    default:
      return null;
  }
}

/** anyof: plain tests only ("any of" is a flat list too). An empty anyof never matches, so no rule says it. */
function flattenAny(children: readonly Test[]): Flat | null {
  if (!children.length) return null;
  const list = children.map(plainCondition);
  return list.every(Boolean) ? { all: [], any: list as RuleCondition[], none: [] } : null;
}

/** allof: its parts together, with at most one anyof among them (a rule has one "any of" list). */
function flattenAll(children: readonly Test[]): Flat | null {
  const out: Flat = { all: [], any: [], none: [] };
  for (const child of children) {
    const part = flatten(child);
    if (!part || (part.any.length && out.any.length)) return null;
    out.all.push(...part.all);
    out.any.push(...part.any);
    out.none.push(...part.none);
  }
  return out;
}

// ── Commands as rule actions ────────────────────────────────────────────────

/** Rule actions for an action block to fill in. */
function emptyActions() {
  return { ...EMPTY_ACTIONS, addKeywords: {} as Record<string, true>, moveTo: {} as Record<string, true>, copyTo: {} as Record<string, true> };
}

type ActionDraft = ReturnType<typeof emptyActions>;

/** A Sieve flag as a JMAP keyword: \Seen is $seen; other flags stay as they are. */
const keywordOf = (flag: string) => flag.replace(/^\\(\w+)$/, (_, name: string) => `$${name.toLowerCase()}`);

/** fileinto (:copy) "Folder", into a folder that exists here. */
function fileInto(actions: ActionDraft, { tags, args }: Command, folder: FolderLookup): string | null {
  const id = args[0] ? folder(args[0]) : null;
  if (!id) return `fileinto "${args[0] ?? ''}"`;
  if (tags.includes('copy')) actions.copyTo[id] = true;
  else actions.moveTo[id] = true;
  return null;
}

/** Do what one command says to the rule's actions; returns what to list as skipped when a rule can't. */
function applyCommand(actions: ActionDraft, command: Command, folder: FolderLookup): string | null {
  const { name, tags, args } = command;
  switch (name) {
    case 'fileinto':
      return fileInto(actions, command, folder);
    case 'redirect':
      actions.redirect = { addresses: trueSet(args), keepCopy: tags.includes('copy') };
      return null;
    case 'discard':
      actions.discard = true;
      return null;
    case 'reject':
    case 'ereject':
      actions.reject = { reason: args[0] ?? '' };
      return null;
    case 'addflag':
    case 'setflag':
      for (const flag of args.flatMap((value) => value.split(/\s+/)).filter(Boolean)) actions.addKeywords[keywordOf(flag)] = true;
      return null;
    case 'stop':
      actions.stopProcessing = true;
      return null;
    case 'keep':
      return null;
    default:
      return name;
  }
}

/** An if's { … } block as rule actions; commands a rule can't do are listed as skipped. */
function readActions(reader: Reader, folder: FolderLookup): RuleActions {
  const actions = emptyActions();
  if (reader.isPunct('{')) reader.next();
  while (reader.peek() && !reader.isPunct('}')) {
    const command = reader.command();
    const skipped = command ? applyCommand(actions, command, folder) : null;
    if (skipped !== null) reader.skipped.push(skipped);
  }
  reader.next();
  return actions;
}

const keyed = (list: readonly RuleCondition[]) => Object.fromEntries(list.map((item, index) => [String(index), item]));

/** A test turned around as "none of" conditions, or null when a rule can't say it (not (a and b)). */
function negationOf(flat: Flat | null): RuleCondition[] | null {
  if (!flat || flat.none.length) return null;
  if (flat.any.length && !flat.all.length) return flat.any;
  if (flat.all.length === 1 && !flat.any.length) return flat.all;
  return null;
}

type BranchKind = 'if' | 'elsif' | 'else';

interface Branch {
  readonly rule: Omit<MailRule, 'id'> | null;
  /** The tests of this branch and those before it, turned around, for the next elsif or else; null: they can't be. */
  readonly before: RuleCondition[] | null;
}

/**
 * One branch of an if / elsif / else chain (its word already read) as the
 * rule at `position`. An elsif or else only runs when the branches before it
 * did not match, so the rule also says "none of" their tests. Null rule when
 * anything in it was skipped: the rule would do less than the script did.
 */
function readBranch(reader: Reader, folder: FolderLookup, position: number, kind: BranchKind, before: readonly RuleCondition[] | null): Branch {
  const test = kind === 'else' ? null : reader.test();
  const flat = test ? flatten(test) : { all: [], any: [], none: [] };
  const skippedBefore = reader.skipped.length;
  const actions = readActions(reader, folder);
  const turned = negationOf(flat);
  const next = before && turned ? [...before, ...turned] : null;
  if (!flat || !before) reader.skipped.push(test ? `${kind} ${test.text ?? test.kind}` : 'else');
  if (!flat || !before || reader.skipped.length !== skippedBefore) return { rule: null, before: next };
  return {
    rule: {
      name: `Imported ${position + 1}`,
      isEnabled: true,
      position,
      conditions: { matchAll: keyed(flat.all), matchAny: keyed(flat.any), matchNone: keyed([...flat.none, ...before]) },
      actions,
    },
    before: next,
  };
}

const BRANCHES: ReadonlySet<string> = new Set<BranchKind>(['if', 'elsif', 'else']);

/** The branch word a token is, if it is one. */
const branchOf = (token: Token | undefined): BranchKind | null => (token?.kind === 'word' && BRANCHES.has(token.value) ? (token.value as BranchKind) : null);

/**
 * Anything but a branch, already read: stray punctuation is listed on its own,
 * require only lists extensions, and any other command is listed as skipped
 * with everything up to its end.
 */
function passOver(reader: Reader, token: Token | undefined): void {
  if (token?.kind !== 'word') {
    reader.skipped.push(token?.value ?? '');
    return;
  }
  if (token.value !== 'require') reader.skipped.push(token.value);
  reader.skipCommand();
}

/** Rules from a Sieve script. `folder` turns a fileinto name into a folder id (null: unknown). */
export function importSieve(script: string, folder: FolderLookup): ImportResult {
  const reader = new Reader(tokenize(script));
  const rules: Omit<MailRule, 'id'>[] = [];
  // The current if / elsif chain's tests, turned around (null outside a chain, or when they can't be).
  let before: RuleCondition[] | null = null;
  while (reader.peek()) {
    const token = reader.next();
    const kind = branchOf(token);
    if (!kind) {
      before = null;
      passOver(reader, token);
      continue;
    }
    const branch = readBranch(reader, folder, rules.length, kind, kind === 'if' ? [] : before);
    if (branch.rule) rules.push(branch.rule);
    before = kind === 'else' ? null : branch.before;
  }
  return { rules, skipped: reader.skipped };
}
