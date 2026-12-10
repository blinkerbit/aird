// The list's smaller parts: what each works out, without a screen.
import { describe, expect, it } from 'vitest';
import type { QueryView } from '@engine';
import { t } from '@shell';
import type { ListPlan } from '../data/list';
import type { Email } from '../data/types';
import { archivePath, reorganisePatch, subfolders } from './archive';
import { loadedText, rangeText } from './counts';
import { emlName, messageLink } from './drag';
import { attachmentChips, highPriority, senderFailed } from './extras';
import { tagQuery } from './InboxTabs';
import { cardPhoto } from './people';
import { archivable, categoryFailure, effectiveSettings } from './sections';
import { backFromSnooze, settlePatches } from './snoozed';
import { levelsOf, rowOf } from './SortDialog';
import type { GridHeaderItem } from './MailGrid';

const plan = (patch: Partial<ListPlan> = {}): ListPlan => ({
  parts: [],
  byDate: true,
  title: 'Inbox',
  problems: [],
  searching: false,
  sections: ['snoozed', 'pinned', 'invitations', 'bills', 'newsletters'],
  role: 'inbox',
  account: 'a1',
  people: [],
  ...patch,
});

const heading = (section: GridHeaderItem['section'], count = 3): GridHeaderItem => ({ kind: 'header', key: `section:${section}:`, label: String(section), count, folded: false, level: 'section', section });

describe('counts', () => {
  it('says which rows are on screen, of how many', () => {
    expect(rangeText({ from: 1, to: 50 }, 1234)).toBe(t('mail.list.range', { from: '1', to: '50', total: (1234).toLocaleString() }));
    // Never past the end.
    expect(rangeText({ from: 1, to: 60 }, 12)).toBe(t('mail.list.range', { from: '1', to: '12', total: '12' }));
    expect(rangeText(null, 12)).toBeNull();
    expect(rangeText({ from: 1, to: 1 }, 0)).toBeNull();
  });

  it('announces a place once loaded: its name, how much, how much unread', () => {
    expect(loadedText('Inbox', 2, true, 1)).toBe(`${t('mail.list.loaded', { title: 'Inbox', what: '2 conversations' })} ${t('mail.list.loadedUnread', { count: 1 })}`);
    expect(loadedText('Work', 1, false, 0)).toBe(t('mail.list.loaded', { title: 'Work', what: '1 message' }));
    expect(loadedText('Trash', 0, true, undefined)).toBe(t('mail.list.loadedEmpty', { title: 'Trash' }));
  });
});

describe('sections', () => {
  it('offers Archive all on the kinds of mail and Updates, not on Back from snooze or Pinned', () => {
    expect(archivable(heading('bills'), plan())).toBe(true);
    expect(archivable(heading('rest'), plan())).toBe(true);
    expect(archivable(heading('pinned'), plan())).toBe(false);
    expect(archivable(heading('snoozed'), plan())).toBe(false);
    expect(archivable(heading('bills', 0), plan())).toBe(false);
    // Unread first, without kinds of mail: no Archive all.
    expect(archivable(heading('rest'), plan({ sections: ['snoozed', 'unread'] }))).toBe(false);
    expect(archivable(heading('bills'), plan({ role: 'archive' }))).toBe(false);
    expect(archivable({ ...heading('bills'), level: 'group' }, plan())).toBe(false);
  });

  it('notices when the server refuses to sort into kinds of mail', () => {
    const ok = { status: 'ready' } as QueryView;
    const failed = { status: 'error' } as QueryView;
    const slots = [{ section: 'snoozed' as const }, { section: 'bills' as const }, { section: 'rest' as const }];
    expect(categoryFailure(plan(), slots, [ok, failed, ok])).toBe(true);
    expect(categoryFailure(plan(), slots, [ok, ok, failed])).toBe(true);
    // Back from snooze failing is not about kinds of mail.
    expect(categoryFailure(plan(), slots, [failed, ok, ok])).toBe(false);
    expect(categoryFailure(plan({ sections: ['pinned'] }), slots, [ok, failed, ok])).toBe(false);
  });

  it('leaves the settings alone without sections', () => {
    const base = { conversations: true, sort: 'newest', sortLevels: [], sortEverywhere: false, unreadFirst: false, pinnedOnTop: false, savedSearches: [], tags: [] } as const;
    expect(effectiveSettings(base)).toBe(base);
    expect(effectiveSettings({ ...base, inboxSections: true }).people).toEqual([]);
  });
});

describe('snooze', () => {
  it('lists mail back from snooze until it is read and left', () => {
    const back: Email = { id: 'e1', keywords: { $wassnoozed: true } };
    const still: Email = { id: 'e2', keywords: { $wassnoozed: true, $snoozed: true } };
    expect(backFromSnooze(back)).toBe(true);
    expect(backFromSnooze(still)).toBe(false);
    expect(backFromSnooze(null)).toBe(false);
    expect([...settlePatches([back, still, null, { id: 'e3', keywords: {} }])]).toEqual([['e1', { 'keywords/$wassnoozed': null }]]);
  });
});

describe('custom sort levels', () => {
  it('reads and writes unread first and starred first as keyword sorts', () => {
    const levels = levelsOf([
      { field: 'unread', order: 'up' },
      { field: 'starred', order: 'up' },
      { field: 'none', order: 'down' },
      { field: 'from', order: 'up' },
      { field: 'receivedAt', order: 'down' },
    ]);
    expect(levels).toEqual([
      { property: 'hasKeyword', keyword: '$seen', isAscending: true },
      { property: 'hasKeyword', keyword: '$flagged', isAscending: false },
      { property: 'from', isAscending: true },
    ]);
    expect(levels.map(rowOf)).toEqual([
      { field: 'unread', order: 'up' },
      { field: 'starred', order: 'up' },
      { field: 'from', order: 'up' },
    ]);
    expect(rowOf({ property: 'size', isAscending: false })).toEqual({ field: 'size', order: 'down' });
  });
});

describe('reorganising the archive', () => {
  it('files by year or month, or not at all', () => {
    expect(archivePath('2026-03-09T10:00:00Z', 'single')).toBe('');
    expect(archivePath('2026-03-09T10:00:00Z', 'year')).toBe('2026');
    expect(archivePath('2026-03-09T10:00:00Z', 'month')).toBe('2026/03');
  });

  it('moves a message within the archive only, and only when it is elsewhere', () => {
    const tree = new Set(['archive', 'y2025', 'y2026']);
    expect(reorganisePatch({ id: 'e1', mailboxIds: { y2025: true, work: true } }, 'y2026', tree)).toEqual({ 'mailboxIds/y2025': null, 'mailboxIds/y2026': true });
    expect(reorganisePatch({ id: 'e2', mailboxIds: { y2026: true } }, 'y2026', tree)).toBeNull();
    expect(
      subfolders('archive', [
        { id: 'archive', parentId: null },
        { id: 'y2026', parentId: 'archive' },
        { id: 'm12', parentId: 'y2026' },
        { id: 'work', parentId: null },
      ]),
    ).toEqual(['y2026', 'm12']);
  });
});

describe('dragging rows', () => {
  it('names the .eml after the subject, safely', () => {
    expect(emlName('Q3: plan / budget?')).toBe('Q3 plan budget.eml');
    expect(emlName('')).toBe(`${t('mail.list.noSubject')}.eml`);
  });

  it("links to the message's own page", () => {
    expect(messageLink('a1', 'e1', 'https://mail.example')).toMatch(/^https:\/\/mail\.example\/mail\?.*email=e1/);
  });
});

describe('row extras', () => {
  it('says the sender check failed only once the header is in', () => {
    expect(senderFailed({ id: 'e1' })).toBe(false);
    const failed = { id: 'e2', 'header:Authentication-Results:asText:all': ['mx.example; dmarc=fail header.from=bank.example'] } as unknown as Email;
    expect(senderFailed(failed)).toBe(true);
    const passed = { id: 'e3', 'header:Authentication-Results:asText:all': ['mx.example; dmarc=pass header.from=bank.example'] } as unknown as Email;
    expect(senderFailed(passed)).toBe(false);
  });

  it('marks high priority from either header', () => {
    expect(highPriority({ id: 'e1', 'header:Importance:asText': 'High' })).toBe(true);
    expect(highPriority({ id: 'e2', 'header:X-Priority:asText': '1 (Highest)' })).toBe(true);
    expect(highPriority({ id: 'e3', 'header:X-Priority:asText': '3' })).toBe(false);
  });

  it('shows files as chips, not the pictures the body shows', () => {
    const email: Email = {
      id: 'e1',
      attachments: [
        { partId: '2', blobId: 'b2', name: 'report.pdf', type: 'application/pdf', size: 1000, disposition: 'attachment' },
        { partId: '3', blobId: 'b3', name: 'logo.png', type: 'image/png', size: 100, cid: 'logo@x', disposition: 'inline' },
        { partId: '4', name: 'lost.txt', type: 'text/plain', size: 10 },
      ],
    };
    expect(attachmentChips(email).map((part) => part.name)).toEqual(['report.pdf']);
  });
});

describe('contact photos', () => {
  it('takes a photo before a logo, and only pictures held in the card', () => {
    expect(cardPhoto({ media: { l: { kind: 'logo', uri: 'data:image/png;base64,AAA' }, p: { kind: 'photo', uri: 'data:image/jpeg;base64,BBB' } } })).toEqual({ url: 'data:image/jpeg;base64,BBB' });
    expect(cardPhoto({ media: { p: { kind: 'photo', uri: 'https://tracker.example/me.jpg' } } })).toBeNull();
    expect(cardPhoto({ media: { s: { kind: 'sound', uri: 'data:audio/mp3;base64,AAA' } } })).toBeNull();
    expect(cardPhoto({})).toBeNull();
  });
});

describe('inbox tabs', () => {
  it('turns a tag into a search, quoting names with spaces', () => {
    expect(tagQuery('Work')).toBe('tag:Work');
    expect(tagQuery('Big "deal" now')).toBe('tag:"Big deal now"');
  });
});
