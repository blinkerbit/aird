// Reading another mail app's Sieve script once, to bring its filters over as
// mail rules. It understands the common shapes (if / elsif with header,
// address, size and exists tests, allof / anyof / not, and fileinto,
// redirect, discard, reject, addflag, stop); anything else is listed as
// skipped, never guessed.
import { EMPTY_ACTIONS, type MailRule, type RuleCondition, type RuleOperator } from '../query/rules';

type Token = { kind: 'word' | 'tag' | 'string' | 'number' | 'punct'; value: string };

export interface ImportResult {
  readonly rules: readonly Omit<MailRule, 'id'>[];
  /** Pieces of the script that had no rule equivalent. */
  readonly skipped: readonly string[];
}

function tokenize(script: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < script.length) {
    const char = script[at] ?? '';
    if (/\s/.test(char)) {
      at += 1;
    } else if (char === '#') {
      while (at < script.length && script[at] !== '\n') at += 1;
    } else if (script.startsWith('/*', at)) {
      const end = script.indexOf('*/', at + 2);
      at = end < 0 ? script.length : end + 2;
    } else if (char === '"') {
      let value = '';
      at += 1;
      while (at < script.length && script[at] !== '"') {
        if (script[at] === '\\' && at + 1 < script.length) at += 1;
        value += script[at];
        at += 1;
      }
      at += 1;
      tokens.push({ kind: 'string', value });
    } else if (script.startsWith('text:', at)) {
      const start = script.indexOf('\n', at) + 1;
      const end = script.indexOf('\n.\n', start);
      tokens.push({ kind: 'string', value: script.slice(start, end < 0 ? script.length : end) });
      at = end < 0 ? script.length : end + 3;
    } else if (char === ':') {
      const match = /^:[A-Za-z_][\w-]*/.exec(script.slice(at));
      tokens.push({ kind: 'tag', value: (match?.[0] ?? ':').slice(1).toLowerCase() });
      at += match?.[0].length ?? 1;
    } else if (/\d/.test(char)) {
      const match = /^\d+[KMG]?/i.exec(script.slice(at));
      tokens.push({ kind: 'number', value: match?.[0] ?? char });
      at += match?.[0].length ?? 1;
    } else if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][\w.]*/.exec(script.slice(at));
      tokens.push({ kind: 'word', value: (match?.[0] ?? char).toLowerCase() });
      at += match?.[0].length ?? 1;
    } else {
      tokens.push({ kind: 'punct', value: char });
      at += 1;
    }
  }
  return tokens;
}

interface Test {
  readonly kind: 'all' | 'any' | 'not' | 'one' | 'true' | 'unknown';
  readonly children?: readonly Test[];
  readonly condition?: RuleCondition;
  readonly text?: string;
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
    if (word.value === 'true') return { kind: 'true' };
    if (word.value === 'not') return { kind: 'not', children: [this.test()] };
    if (word.value === 'allof' || word.value === 'anyof') {
      const children: Test[] = [];
      if (this.is('punct', '(')) this.next();
      while (this.peek() && !this.is('punct', ')')) {
        children.push(this.test());
        if (this.is('punct', ',')) this.next();
      }
      this.next();
      return { kind: word.value === 'allof' ? 'all' : 'any', children };
    }
    const tags: string[] = [];
    const args: string[][] = [];
    let size: string | null = null;
    while (this.peek() && !this.is('punct', '{') && !this.is('punct', ',') && !this.is('punct', ')')) {
      if (this.is('tag')) tags.push(this.next()?.value ?? '');
      else if (this.is('number')) size = this.next()?.value ?? null;
      else if (this.is('string') || this.is('punct', '[')) args.push(this.strings());
      else this.next();
    }
    return { kind: 'one', ...this.condition(word.value, tags, args, size) };
  }

  condition(name: string, tags: readonly string[], args: readonly string[][], size: string | null): { condition?: RuleCondition; text: string } {
    const text = `${name} ${tags.map((tag) => `:${tag}`).join(' ')} ${args.map((list) => list.join('|')).join(' ')}`.trim();
    const operator: RuleOperator = tags.includes('is') ? 'is' : tags.includes('matches') ? 'matches' : 'contains';
    const values = (list: readonly string[] = []) => Object.fromEntries(list.map((value) => [value, true as const]));
    if (name === 'size' && size) {
      const units: Readonly<Record<string, number>> = { k: 1, m: 1024, g: 1024 * 1024 };
      const match = /^(\d+)([KMG]?)$/i.exec(size);
      const kilobytes = match ? Math.max(1, Math.round(Number(match[1]) * (units[(match[2] ?? '').toLowerCase()] ?? 1 / 1024))) : 0;
      if (!kilobytes) return { text };
      return { condition: { '@type': tags.includes('under') ? 'SizeUnder' : 'SizeOver', kilobytes }, text };
    }
    if (tags.includes('regex') || tags.includes('count') || tags.includes('value')) return { text };
    const [headers = [], keys = []] = args;
    if (name === 'address' || name === 'header') {
      const lower = headers.map((header) => header.toLowerCase());
      const domain = tags.includes('domain');
      const kind = lower.length === 1 ? lower[0] : lower.join(',');
      const typeFor: Readonly<Record<string, RuleCondition['@type']>> = { from: 'From', to: 'To', cc: 'Cc', 'to,cc': 'ToOrCc', 'cc,to': 'ToOrCc', subject: 'Subject' };
      const type = kind ? typeFor[kind] : undefined;
      if (type && type !== 'Subject' && name === 'address') return { condition: { '@type': type as 'From', operator: domain ? 'domain' : operator, values: values(keys) }, text };
      if (type) return { condition: { '@type': type as 'From', operator, values: values(keys) }, text };
      if (lower.length === 1 && lower[0]) return { condition: { '@type': 'Header', header: lower[0], operator, values: values(keys) }, text };
      return { text };
    }
    if (name === 'exists' && args[0]?.map((value) => value.toLowerCase()).includes('list-id')) return { condition: { '@type': 'MailingList' }, text };
    if (name === 'body' && keys.length === 0 && headers.length) return { condition: { '@type': 'Body', operator, values: values(headers) }, text };
    return { text };
  }
}

function flatten(test: Test): { all: RuleCondition[]; any: RuleCondition[]; none: RuleCondition[] } | null {
  const conditionOf = (child: Test) => (child.kind === 'one' ? (child.condition ?? null) : null);
  if (test.kind === 'true') return { all: [], any: [], none: [] };
  if (test.kind === 'one') return test.condition ? { all: [test.condition], any: [], none: [] } : null;
  if (test.kind === 'not') {
    const inner = test.children?.[0];
    const condition = inner ? conditionOf(inner) : null;
    return condition ? { all: [], any: [], none: [condition] } : null;
  }
  const children = test.children ?? [];
  if (test.kind === 'any') {
    const list = children.map(conditionOf);
    return list.every(Boolean) ? { all: [], any: list as RuleCondition[], none: [] } : null;
  }
  if (test.kind === 'all') {
    const out = { all: [] as RuleCondition[], any: [] as RuleCondition[], none: [] as RuleCondition[] };
    for (const child of children) {
      const part = flatten(child);
      if (!part || (part.any.length && out.any.length)) return null;
      out.all.push(...part.all);
      out.any.push(...part.any);
      out.none.push(...part.none);
    }
    return out;
  }
  return null;
}

/** Rules from a Sieve script. `folder` turns a fileinto name into a folder id (null: unknown). */
export function importSieve(script: string, folder: (name: string) => string | null): ImportResult {
  const reader = new Reader(tokenize(script));
  const rules: Omit<MailRule, 'id'>[] = [];
  const keyed = (list: readonly RuleCondition[]) => Object.fromEntries(list.map((item, index) => [String(index), item]));
  while (reader.peek()) {
    const word = reader.peek();
    if (word?.kind === 'word' && (word.value === 'if' || word.value === 'elsif')) {
      reader.next();
      const test = reader.test();
      const flat = flatten(test);
      const actions = { ...EMPTY_ACTIONS, addKeywords: {} as Record<string, true>, moveTo: {} as Record<string, true>, copyTo: {} as Record<string, true> };
      let usable = !!flat;
      const startSkipped = reader.skipped.length;
      if (reader.is('punct', '{')) reader.next();
      while (reader.peek() && !reader.is('punct', '}')) {
        const command = reader.next();
        if (command?.kind !== 'word') continue;
        const tags: string[] = [];
        const args: string[] = [];
        while (reader.peek() && !reader.is('punct', ';') && !reader.is('punct', '}')) {
          if (reader.is('tag')) tags.push(reader.next()?.value ?? '');
          else if (reader.is('string') || reader.is('punct', '[')) args.push(...reader.strings());
          else reader.next();
        }
        if (reader.is('punct', ';')) reader.next();
        switch (command.value) {
          case 'fileinto': {
            const id = args[0] ? folder(args[0]) : null;
            if (!id) {
              reader.skipped.push(`fileinto "${args[0] ?? ''}"`);
              usable = false;
            } else if (tags.includes('copy')) actions.copyTo[id] = true;
            else actions.moveTo[id] = true;
            break;
          }
          case 'redirect':
            Object.assign(actions, { redirect: { addresses: Object.fromEntries(args.map((address) => [address, true as const])), keepCopy: tags.includes('copy') } });
            break;
          case 'discard':
            Object.assign(actions, { discard: true });
            break;
          case 'reject':
          case 'ereject':
            Object.assign(actions, { reject: { reason: args[0] ?? '' } });
            break;
          case 'addflag':
          case 'setflag':
            for (const flag of args.flatMap((value) => value.split(/\s+/)).filter(Boolean)) actions.addKeywords[flag.replace(/^\\(\w+)$/, (_, name: string) => `$${name.toLowerCase()}`)] = true;
            break;
          case 'stop':
            Object.assign(actions, { stopProcessing: true });
            break;
          case 'keep':
            break;
          default:
            reader.skipped.push(command.value);
            usable = false;
        }
      }
      reader.next();
      if (!flat) reader.skipped.push(`if ${test.text ?? test.kind}`);
      if (usable && flat && reader.skipped.length === startSkipped) {
        rules.push({
          name: `Imported ${rules.length + 1}`,
          isEnabled: true,
          position: rules.length,
          conditions: { matchAll: keyed(flat.all), matchAny: keyed(flat.any), matchNone: keyed(flat.none) },
          actions,
        });
      }
    } else if (word?.kind === 'word' && (word.value === 'require' || word.value === 'else')) {
      reader.next();
      if (word.value === 'require') reader.skipCommand();
      else if (reader.is('punct', '{')) reader.skipCommand();
    } else {
      reader.skipped.push(word?.value ?? '');
      reader.skipCommand();
    }
  }
  return { rules, skipped: reader.skipped };
}
