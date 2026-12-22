// "Mentions me": is:mentioned in the search box and the filter panel, the
// header condition with the keyword as its fallback, the @ mark on rows, and
// the automatic tags Aird's server puts on mail (✦ chips, hidden on request).
import { describe, expect, it, vi } from 'vitest';
import type { Email } from '../data/types';
import { fromISODate, type PlainDate } from '@lib/time';
import { setSetting, t } from '@shell';
import { asksMentions, tagResolver } from '../data/list';
import { autoKeyOf, autoKeyword, mentionsMe } from '../data/types';
import { userTags } from '../list/MailRow';
import { readFilters, toggleFlag, writeFilters, EMPTY_FORM } from './filters';
import { compileMailText, mentionsFilter, MENTIONS_KEYWORD, type MailQueryContext } from './jmap';

const TODAY = fromISODate('2026-12-20') as PlainDate;
const CTX: MailQueryContext = { mailbox: () => null, tag: (name) => name, timeZone: 'UTC', today: TODAY, me: () => ['ana@aird.example', 'Ana.Lima@corp.example'] };

describe('is:mentioned', () => {
  it('asks for the mentions header naming one of my addresses, or the keyword', () => {
    expect(compileMailText('is:mentioned', CTX).filter).toEqual({
      operator: 'OR',
      conditions: [{ header: ['X-Aird-Mentions', 'ana@aird.example'] }, { header: ['X-Aird-Mentions', 'ana.lima@corp.example'] }, { hasKeyword: MENTIONS_KEYWORD }],
    });
    // Other spellings, and with other terms.
    expect(compileMailText('is:mentionsme', CTX).filter).toEqual(compileMailText('is:mentioned', CTX).filter);
    expect(compileMailText('is:unread is:mention', CTX).filter).toMatchObject({ operator: 'AND', conditions: [{ notKeyword: '$seen' }, { operator: 'OR' }] });
  });

  it('uses only the keyword once the server refused the header condition, or before my addresses are known', () => {
    expect(compileMailText('is:mentioned', { ...CTX, mentionsByKeyword: true }).filter).toEqual({ hasKeyword: MENTIONS_KEYWORD });
    expect(compileMailText('is:mentioned', { ...CTX, me: () => [] }).filter).toEqual({ hasKeyword: MENTIONS_KEYWORD });
    expect(mentionsFilter(undefined)).toEqual({ hasKeyword: '$aird-mentions-me' });
    // My addresses are asked for only when the search needs them.
    const me = vi.fn(() => []);
    compileMailText('is:unread', { ...CTX, me });
    expect(me).not.toHaveBeenCalled();
  });

  it('is told apart in what is typed, negated too', () => {
    expect(asksMentions('is:mentioned')).toBe(true);
    expect(asksMentions('from:ravi (is:mentions)')).toBe(true);
    expect(asksMentions('-is:mentioned')).toBe(true);
    expect(asksMentions('is:mentionedx')).toBe(false);
    expect(asksMentions('mentioned')).toBe(false);
  });

  it('is a chip in the filter panel, read from and written to the search', () => {
    expect(readFilters('is:mentioned report', TODAY)).toMatchObject({ mentions: true, words: 'report', rest: '' });
    expect(writeFilters({ ...EMPTY_FORM, mentions: true, unread: true })).toBe('is:unread is:mentioned');
    expect(toggleFlag('report', 'mentions', true, TODAY)).toBe('report is:mentioned');
    expect(toggleFlag('report is:mentionsme', 'mentions', false, TODAY)).toBe('report');
  });
});

describe('the @ mark', () => {
  const me = new Set(['ana@aird.example']);
  const named = (list: unknown): Pick<Email, 'keywords'> => ({ keywords: {}, 'header:X-Aird-Mentions:asAddresses': list }) as Pick<Email, 'keywords'>;
  it('shows when the header names me, or the server marked it', () => {
    expect(mentionsMe(named([{ name: null, email: 'Ana@aird.example' }]), me)).toBe(true);
    expect(mentionsMe(named([{ email: 'ravi@aird.example' }]), me)).toBe(false);
    expect(mentionsMe({ keywords: { '$aird-mentions-me': true } }, me)).toBe(true);
    expect(mentionsMe({ keywords: {} }, me)).toBe(false);
    expect(mentionsMe(named(null), me)).toBe(false);
  });
});

describe('automatic tags on mail', () => {
  it('knows its own keywords and nothing else', () => {
    expect(autoKeyOf('$aird-newsletter')).toBe('newsletter');
    expect(autoKeyOf('$AIRD-Invite')).toBe('invite');
    expect(autoKeyOf('$aird-mentions-me')).toBe('mentions-me');
    expect(autoKeyOf('$aird-whatever')).toBeNull();
    expect(autoKeyOf('$aird.from.mb1')).toBeNull();
    expect(autoKeyword('invite')).toBe('$aird-invite');
  });

  it('shows as quiet ✦ chips after your own tags, or not at all when hidden', async () => {
    const email = { keywords: { '$aird-newsletter': true, $label_work: true, $seen: true, '$aird-invite': false } };
    const tags = new Map([['$label_work', { id: 'work', name: 'Work', color: 'blue' as const, jmapKeyword: '$label_work' }]]);
    expect(userTags(email, tags, false).map((tag) => tag.name)).toEqual(['Work', `✦ ${t('tags.auto.name.newsletter')}`]);
    expect(userTags(email, tags, true).map((tag) => tag.name)).toEqual(['Work']);
    await setSetting('tags.auto.hide', true);
    expect(userTags(email, tags).map((tag) => tag.name)).toEqual(['Work']);
    await setSetting('tags.auto.hide', false);
  });

  it('can be searched with tag:', () => {
    const resolve = tagResolver([{ name: 'Work', keyword: '$label_work' } as never]);
    expect(resolve('newsletter')).toBe('$aird-newsletter');
    expect(resolve('✦invite')).toBe('$aird-invite');
    expect(resolve('work')).toBe('$label_work');
    expect(resolve('holiday plans')).toBe('holiday_plans');
  });
});
