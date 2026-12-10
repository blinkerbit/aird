import { describe, expect, it } from 'vitest';
import { compileRule, ruleFilter, ruleText, type RuleCondition, type RuleContext } from './rules';

const ctx: RuleContext = { tag: (name) => `$label_${name.toLowerCase()}`, tagName: (keyword) => keyword.replace(/^\$label_/, '') };

/** The one condition a single term compiles to. */
function one(text: string): RuleCondition | undefined {
  const { conditions, problems } = compileRule(text, ctx);
  expect(problems).toEqual([]);
  return conditions?.matchAll[0];
}

describe('compileRule', () => {
  it('reads text fields, with domains, wildcards and phrases', () => {
    expect(one('from:ana')).toEqual({ '@type': 'From', operator: 'contains', values: { ana: true } });
    expect(one('from:@Example.COM')).toEqual({ '@type': 'From', operator: 'domain', values: { 'example.com': true } });
    expect(one('to:"Ana Lima"')).toEqual({ '@type': 'To', operator: 'contains', values: { 'Ana Lima': true } });
    expect(one('cc:*@team.example')).toEqual({ '@type': 'Cc', operator: 'matches', values: { '*@team.example': true } });
    expect(one('subject:inv?ice')).toEqual({ '@type': 'Subject', operator: 'matches', values: { 'inv?ice': true } });
    expect(one('body:hello')).toEqual({ '@type': 'Body', operator: 'contains', values: { hello: true } });
    expect(one('hello')).toEqual({ '@type': 'Body', operator: 'contains', values: { hello: true } });
    expect(one('filename:@report')).toEqual({ '@type': 'AttachmentName', operator: 'contains', values: { '@report': true } });
    expect(one('type:pdf')).toEqual({ '@type': 'AttachmentType', operator: 'contains', values: { pdf: true } });
  });

  it('reads the other fields', () => {
    expect(one('has:attachment')).toEqual({ '@type': 'HasAttachment' });
    expect(one('has:Attachments')).toEqual({ '@type': 'HasAttachment' });
    expect(one('is:important')).toEqual({ '@type': 'Importance', level: 'high' });
    expect(one('is:Starred')).toEqual({ '@type': 'Keyword', keywords: { $flagged: true } });
    expect(one('is:flagged')).toEqual({ '@type': 'Keyword', keywords: { $flagged: true } });
    expect(one('tag:Work')).toEqual({ '@type': 'Keyword', keywords: { $label_work: true } });
    expect(one('larger:1MB')).toEqual({ '@type': 'SizeOver', kilobytes: 1024 });
    expect(one('smaller:10KB')).toEqual({ '@type': 'SizeUnder', kilobytes: 10 });
    expect(one('larger:100')).toEqual({ '@type': 'SizeOver', kilobytes: 1 });
    expect(one('header:X-Mailer=Thing')).toEqual({ '@type': 'Header', header: 'x-mailer', operator: 'contains', values: { Thing: true } });
    expect(one('header:"X-Mailer = Thing"')).toEqual({ '@type': 'Header', header: 'x-mailer', operator: 'contains', values: { Thing: true } });
    expect(one('list:*')).toEqual({ '@type': 'MailingList' });
    expect(one('list:""')).toEqual({ '@type': 'MailingList' });
    expect(one('list:weekly')).toEqual({ '@type': 'Header', header: 'list-id', operator: 'contains', values: { weekly: true } });
    expect(one('spam:0')).toEqual({ '@type': 'SpamScore', percent: 0 });
    expect(one('spam:100')).toEqual({ '@type': 'SpamScore', percent: 100 });
    expect(one('in:inbox')).toEqual({ '@type': 'Body', operator: 'contains', values: { 'in:inbox': true } });
  });

  it('says which terms stand in the way', () => {
    const problems = (text: string) => compileRule(text, ctx);
    expect(problems('has:link')).toEqual({ conditions: null, problems: [{ field: 'has', value: 'link', reason: 'badValue' }] });
    expect(problems('is:unread').problems).toEqual([{ field: 'is', value: 'unread', reason: 'unsupported' }]);
    expect(problems('larger:huge').problems).toEqual([{ field: 'larger', value: 'huge', reason: 'badSize' }]);
    expect(problems('header:X-Mailer').problems).toEqual([{ field: 'header', value: 'X-Mailer', reason: 'badValue' }]);
    expect(problems('header:=x').problems).toEqual([{ field: 'header', value: 'x', reason: 'badValue' }]);
    expect(problems('spam:101').problems).toEqual([{ field: 'spam', value: '101', reason: 'badValue' }]);
    expect(problems('spam:lots').problems).toEqual([{ field: 'spam', value: 'lots', reason: 'badValue' }]);
    expect(problems('from:@').problems).toEqual([]);
    expect(problems('from:" "').problems).toEqual([{ field: 'from', value: ' ', reason: 'badValue' }]);
  });

  it('builds match all, any and none', () => {
    expect(compileRule('from:ana -subject:spam (to:a OR cc:b)', ctx)).toEqual({
      conditions: {
        matchAll: { '0': { '@type': 'From', operator: 'contains', values: { ana: true } } },
        matchAny: {
          '0': { '@type': 'To', operator: 'contains', values: { a: true } },
          '1': { '@type': 'Cc', operator: 'contains', values: { b: true } },
        },
        matchNone: { '0': { '@type': 'Subject', operator: 'contains', values: { spam: true } } },
      },
      problems: [],
    });
    expect(compileRule('', ctx)).toEqual({ conditions: null, problems: [] });
  });

  it('refuses shapes a rule cannot hold', () => {
    expect(compileRule('(from:a OR from:b) (to:c OR to:d)', ctx).problems).toEqual([{ field: null, value: 'to:c OR to:d', reason: 'unsupported' }]);
    expect(compileRule('from:a OR (to:b to:c)', ctx).problems).toEqual([{ field: null, value: 'to:b to:c', reason: 'unsupported' }]);
    expect(compileRule('-(from:a from:b)', ctx).problems).toEqual([{ field: null, value: '-(from:a from:b)', reason: 'unsupported' }]);
  });
});

describe('ruleText and ruleFilter', () => {
  it('prints conditions back as query text', () => {
    const { conditions } = compileRule('from:@example.com to:"Ana Lima" -tag:work (subject:a OR larger:2MB) is:starred list:*', ctx);
    expect(conditions).not.toBeNull();
    const text = ruleText(conditions!, ctx);
    expect(text).toBe('from:@example.com to:"Ana Lima" is:starred list:* subject:a OR larger:=2048KB -tag:work');
    expect(compileRule(text, ctx).conditions).toEqual(conditions);
  });

  it('turns conditions into a JMAP filter, or null when they cannot be searched', () => {
    const { conditions } = compileRule('from:@example.com subject:inv*ce -has:attachment (tag:work OR smaller:1MB)', ctx);
    expect(ruleFilter(conditions!)).toEqual({
      operator: 'AND',
      conditions: [
        { from: '@example.com' },
        { subject: 'inv ce' },
        { operator: 'OR', conditions: [{ hasKeyword: '$label_work' }, { maxSize: 1024 * 1024 }] },
        { operator: 'NOT', conditions: [{ hasAttachment: true }] },
      ],
    });
    expect(ruleFilter(compileRule('is:important', ctx).conditions!)).toBeNull();
    expect(ruleFilter({ matchAll: {}, matchAny: {}, matchNone: {} })).toEqual({});
  });
});
