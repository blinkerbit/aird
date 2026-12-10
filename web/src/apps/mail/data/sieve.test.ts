import { describe, expect, it } from 'vitest';
import { EMPTY_ACTIONS, type RuleCondition } from '../query/rules';
import { importSieve } from './sieve';

const FOLDERS = new Map([
  ['invoices', 'f-invoices'],
  ['work/clients', 'f-clients'],
]);
const folder = (name: string) => FOLDERS.get(name.toLowerCase()) ?? null;
const keyed = (...list: RuleCondition[]) => Object.fromEntries(list.map((item, index) => [String(index), item]));

describe('importSieve', () => {
  it('imports a filter with its folder, skipping require and comments', () => {
    const script = [
      'require ["fileinto", "imap4flags"];',
      '# rule:[Invoices]',
      '/* a block',
      '   comment */',
      'if header :contains "subject" "invoice" {',
      '  fileinto "Invoices";',
      '  stop;',
      '}',
    ].join('\n');
    expect(importSieve(script, folder)).toEqual({
      rules: [
        {
          name: 'Imported 1',
          isEnabled: true,
          position: 0,
          conditions: { matchAll: keyed({ '@type': 'Subject', operator: 'contains', values: { invoice: true } }), matchAny: {}, matchNone: {} },
          actions: { ...EMPTY_ACTIONS, moveTo: { 'f-invoices': true }, stopProcessing: true },
        },
      ],
      skipped: [],
    });
  });

  it('reads address tests, match types and flags', () => {
    const script = 'if address :domain :is "from" "example.com" { addflag "\\\\Flagged"; setflag "\\\\Seen \\\\Answered custom"; }';
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([]);
    expect(rules[0]?.conditions.matchAll).toEqual(keyed({ '@type': 'From', operator: 'domain', values: { 'example.com': true } }));
    expect(rules[0]?.actions.addKeywords).toEqual({ $flagged: true, $seen: true, $answered: true, custom: true });
  });

  it('keeps the match type for header tests and other headers', () => {
    const script = [
      'if header :is "From" "ana@example.com" { stop; }',
      'if address :matches "to" "*@team.example" { stop; }',
      'if header :contains ["to", "cc"] "list" { stop; }',
      'if header :contains ["CC", "To"] "list" { stop; }',
      'if header :is "X-Priority" "1" { stop; }',
      'if header :contains "subject" "say \\"hi\\"" { stop; }',
      'IF Header :Contains "Subject" "Mixed" { STOP; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([]);
    expect(rules.map((rule) => rule.conditions.matchAll[0])).toEqual([
      { '@type': 'From', operator: 'is', values: { 'ana@example.com': true } },
      { '@type': 'To', operator: 'matches', values: { '*@team.example': true } },
      { '@type': 'ToOrCc', operator: 'contains', values: { list: true } },
      { '@type': 'ToOrCc', operator: 'contains', values: { list: true } },
      { '@type': 'Header', header: 'x-priority', operator: 'is', values: { '1': true } },
      { '@type': 'Subject', operator: 'contains', values: { 'say "hi"': true } },
      { '@type': 'Subject', operator: 'contains', values: { Mixed: true } },
    ]);
    expect(rules.map((rule) => [rule.name, rule.position])).toEqual([
      ['Imported 1', 0],
      ['Imported 2', 1],
      ['Imported 3', 2],
      ['Imported 4', 3],
      ['Imported 5', 4],
      ['Imported 6', 5],
      ['Imported 7', 6],
    ]);
  });

  it('reads sizes in bytes, K, M and G', () => {
    const script = [
      'if size :over 100K { stop; }',
      'if size :under 2M { stop; }',
      'if size :over 1g { stop; }',
      'if size :over 500 { stop; }',
      'if size :over 5000 { stop; }',
    ].join('\n');
    const { rules } = importSieve(script, folder);
    expect(rules.map((rule) => rule.conditions.matchAll[0])).toEqual([
      { '@type': 'SizeOver', kilobytes: 100 },
      { '@type': 'SizeUnder', kilobytes: 2048 },
      { '@type': 'SizeOver', kilobytes: 1024 * 1024 },
      { '@type': 'SizeOver', kilobytes: 1 },
      { '@type': 'SizeOver', kilobytes: 5 },
    ]);
  });

  it('flattens allof, anyof and not', () => {
    const script = [
      'if anyof (header :contains "from" "alice", address :matches "to" "*@team.example") { fileinto :copy "Work/Clients"; }',
      'if allof (not exists "list-id", size :over 100K, header :is "x-priority" "1", anyof (header :contains "subject" "a", header :contains "subject" "b")) { discard; }',
      'if allof (header :contains "from" "x", allof (not header :contains "subject" "y", true)) { keep; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([]);
    expect(rules[0]?.conditions).toEqual({
      matchAll: {},
      matchAny: keyed({ '@type': 'From', operator: 'contains', values: { alice: true } }, { '@type': 'To', operator: 'matches', values: { '*@team.example': true } }),
      matchNone: {},
    });
    expect(rules[0]?.actions).toEqual({ ...EMPTY_ACTIONS, copyTo: { 'f-clients': true } });
    expect(rules[1]?.conditions).toEqual({
      matchAll: keyed({ '@type': 'SizeOver', kilobytes: 100 }, { '@type': 'Header', header: 'x-priority', operator: 'is', values: { '1': true } }),
      matchAny: keyed({ '@type': 'Subject', operator: 'contains', values: { a: true } }, { '@type': 'Subject', operator: 'contains', values: { b: true } }),
      matchNone: keyed({ '@type': 'MailingList' }),
    });
    expect(rules[1]?.actions).toEqual({ ...EMPTY_ACTIONS, discard: true });
    expect(rules[2]?.conditions).toEqual({
      matchAll: keyed({ '@type': 'From', operator: 'contains', values: { x: true } }),
      matchAny: {},
      matchNone: keyed({ '@type': 'Subject', operator: 'contains', values: { y: true } }),
    });
    expect(rules[2]?.actions).toEqual(EMPTY_ACTIONS);
  });

  it('imports true, exists and body tests, and multi-line strings', () => {
    const script = [
      'if true { fileinto "Invoices"; }',
      'if exists ["X-Other", "List-Id"] { stop; }',
      'if body :text :contains text:',
      'invoice due',
      '.',
      '{ stop; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([]);
    expect(rules.map((rule) => rule.conditions)).toEqual([
      { matchAll: {}, matchAny: {}, matchNone: {} },
      { matchAll: keyed({ '@type': 'MailingList' }), matchAny: {}, matchNone: {} },
      { matchAll: keyed({ '@type': 'Body', operator: 'contains', values: { 'invoice due': true } }), matchAny: {}, matchNone: {} },
    ]);
  });

  it('reads redirect, reject and elsif', () => {
    const script = [
      'if header :contains "subject" "fwd" { redirect :copy "ana@example.com"; }',
      'elsif header :contains "subject" "nope" { reject "Not here"; }',
      'elsif header :contains "subject" "away" { ereject text:',
      'Gone',
      '.',
      '; }',
      'else { fileinto "Invoices"; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([]);
    expect(rules.map((rule) => rule.actions)).toEqual([
      { ...EMPTY_ACTIONS, redirect: { addresses: { 'ana@example.com': true }, keepCopy: true } },
      { ...EMPTY_ACTIONS, reject: { reason: 'Not here' } },
      { ...EMPTY_ACTIONS, reject: { reason: 'Gone' } },
      { ...EMPTY_ACTIONS, moveTo: { 'f-invoices': true } },
    ]);
    // An elsif or else runs only when the branches before it did not match.
    const subject = (word: string): RuleCondition => ({ '@type': 'Subject', operator: 'contains', values: { [word]: true } });
    expect(rules.map((rule) => rule.conditions)).toEqual([
      { matchAll: keyed(subject('fwd')), matchAny: {}, matchNone: {} },
      { matchAll: keyed(subject('nope')), matchAny: {}, matchNone: keyed(subject('fwd')) },
      { matchAll: keyed(subject('away')), matchAny: {}, matchNone: keyed(subject('fwd'), subject('nope')) },
      { matchAll: {}, matchAny: {}, matchNone: keyed(subject('fwd'), subject('nope'), subject('away')) },
    ]);
  });

  it('skips an elsif or else whose earlier tests a rule cannot turn around', () => {
    const script = [
      'if allof (header :contains "subject" "a", header :contains "subject" "b") { stop; }',
      'elsif header :contains "subject" "c" { stop; }',
      'else { stop; }',
      'if anyof (header :contains "subject" "d", header :contains "subject" "e") { stop; }',
      'else { fileinto "Invoices"; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual(['elsif header :contains subject c', 'else']);
    expect(rules).toHaveLength(3);
    // not (d or e) is "none of d, e".
    expect(rules[2]?.conditions.matchNone).toEqual(
      keyed({ '@type': 'Subject', operator: 'contains', values: { d: true } }, { '@type': 'Subject', operator: 'contains', values: { e: true } }),
    );
  });

  it('never hangs on a text: block cut short, and reads dot-stuffed and CRLF lines', () => {
    expect(importSieve('if true { stop; }\n.\nif true { reject text:', folder).rules).toHaveLength(2);
    const { rules } = importSieve('if true { reject text:\r\n..dot first\r\nsecond\r\n.\r\n; }', folder);
    expect(rules[0]?.actions.reject).toEqual({ reason: '.dot first\nsecond' });
  });

  it('keeps headers after :comparator, takes inherited names as plain headers, and skips an empty anyof', () => {
    const { rules, skipped } = importSieve(
      ['if header :comparator "i;ascii-casemap" :contains "subject" "x" { stop; }', 'if header :is "constructor" "y" { stop; }', 'if anyof () { stop; }'].join('\n'),
      folder,
    );
    expect(rules.map((rule) => rule.conditions.matchAll)).toEqual([
      keyed({ '@type': 'Subject', operator: 'contains', values: { x: true } }),
      keyed({ '@type': 'Header', header: 'constructor', operator: 'is', values: { y: true } }),
    ]);
    expect(skipped).toEqual(['if any']);
  });

  it('lists what has no rule equivalent, and imports nothing of that if', () => {
    const script = [
      'if header :regex "subject" "^\\\\[spam\\\\]" { fileinto "Junk"; }',
      'if header :contains "subject" "hello" { vacation "Away"; notify "x"; }',
      'if header :contains ["from", "to"] "x" { stop; }',
      'if envelope :is "from" "a@b.example" { stop; }',
      'if not anyof (header :contains "from" "a") { stop; }',
      'if allof (anyof (header :contains "from" "a"), anyof (header :contains "from" "b")) { stop; }',
      'if anyof (true) { stop; }',
      'if header :count "ge" "received" "5" { stop; }',
      'vacation :days 7 "Away";',
      '}',
      'if header :contains "subject" "kept" { stop; }',
    ].join('\n');
    const { rules, skipped } = importSieve(script, folder);
    expect(skipped).toEqual([
      'fileinto "Junk"',
      'if header :regex subject ^\\[spam\\]',
      'vacation',
      'notify',
      'if header :contains from|to x',
      'if envelope :is from a@b.example',
      'if not',
      'if all',
      'if any',
      'if header :count ge received 5',
      'vacation',
      '}',
    ]);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ name: 'Imported 1', position: 0, conditions: { matchAll: keyed({ '@type': 'Subject', operator: 'contains', values: { kept: true } }) } });
  });

  it('copes with scripts cut short', () => {
    expect(importSieve('', folder)).toEqual({ rules: [], skipped: [] });
    expect(importSieve('if header :contains "subject" "abc', folder)).toEqual({
      rules: [
        {
          name: 'Imported 1',
          isEnabled: true,
          position: 0,
          conditions: { matchAll: keyed({ '@type': 'Subject', operator: 'contains', values: { abc: true } }), matchAny: {}, matchNone: {} },
          actions: EMPTY_ACTIONS,
        },
      ],
      skipped: [],
    });
    expect(importSieve('if "x" { stop; } ; if', folder)).toEqual({ rules: [], skipped: ['if x', ';', 'if '] });
  });
});
