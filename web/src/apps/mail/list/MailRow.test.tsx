import { fireEvent, render } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '@shell';
import type { Email } from '../data/types';
import type { GridRowItem } from './MailGrid';
import { MailRow, type RowEnv } from './MailRow';

// The engine as far as a row needs it: the records it reads.
const fake = vi.hoisted(() => ({ records: new Map<string, unknown>() }));

vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRow: (_where: unknown, id: string | null | undefined) => (id ? (fake.records.get(id) ?? null) : null),
  getEngine: () => ({ record: (_where: unknown, id: string) => ({ value: fake.records.get(id), peek: () => fake.records.get(id) }) }),
}));

const ROW: GridRowItem = { kind: 'row', key: 'a1\ne1', account: 'a1', id: 'e1', slot: 0, index: 0, expandable: false, expanded: false };

const EMAIL: Email = {
  id: 'e1',
  threadId: 't1',
  mailboxIds: { work: true },
  keywords: { $seen: true },
  subject: 'Budget',
  from: [{ name: 'Ben', email: 'ben@example.com' }],
  receivedAt: '2026-12-09T10:00:00Z',
  preview: 'Numbers for Q1',
  size: 1000,
};

const env = (patch: Partial<RowEnv> = {}): RowEnv => ({
  conversations: false,
  role: null,
  density: 'regular',
  shape: 'stacked',
  preview: true,
  tagTint: false,
  tags: new Map(),
  me: new Set(['ana@example.com']),
  showFolders: true,
  folderName: (_account, id) => (id === 'work' ? 'Work' : null),
  currentFolder: null,
  hoverActions: [],
  hoverStyle: 'inline',
  now: Date.UTC(2026, 11, 10, 12),
  run: () => undefined,
  ...patch,
});

afterEach(() => fake.records.clear());

const chips = (container: Element) => [...container.querySelectorAll('.mail-folder-chip')].map((chip) => chip.textContent);

describe('MailRow', () => {
  it('shows the source folder in views across folders, with or without the preview line', () => {
    fake.records.set('e1', EMAIL);
    const state = { active: false, selected: false, toggle: () => undefined };
    for (const patch of [{}, { preview: false }, { density: 'xcompact' as const }, { shape: 'oneline' as const }]) {
      const { container, unmount } = render(<MailRow item={ROW} state={state} env={env(patch)} />);
      expect(chips(container)).toEqual(['Work']);
      unmount();
    }
  });

  it('ticks the row from its picture', () => {
    fake.records.set('e1', EMAIL);
    const toggle = vi.fn();
    const { container } = render(<MailRow item={ROW} state={{ active: false, selected: false, toggle }} env={env()} />);
    const picture = container.querySelector('.mail-pick');
    expect(picture).toBeTruthy();
    fireEvent.click(picture as Element, { shiftKey: true });
    expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ shiftKey: true }));
  });

  it('marks mail waiting to be sent, high priority, back from snooze and failing the sender check', () => {
    fake.records.set('e1', {
      ...EMAIL,
      keywords: { $seen: true, $wassnoozed: true, $important: true },
      'header:Importance:asText': 'high',
      'header:Authentication-Results:asText:all': ['mx.example; dmarc=fail header.from=example.com'],
    });
    const state = { active: false, selected: false, toggle: () => undefined };
    const { container } = render(<MailRow item={ROW} state={state} env={env({ shape: 'oneline', scheduled: new Set(['a1\ne1']) })} />);
    const marks = [...container.querySelectorAll('.mail-row-icon')].map((icon) => icon.getAttribute('title'));
    expect(marks).toEqual([t('mail.state.senderUnverified'), t('mail.state.scheduled'), t('mail.state.backFromSnooze'), t('mail.state.highPriority'), t('mail.state.important')]);
    // Stacked rows put the failed check on the picture instead.
    const stacked = render(<MailRow item={ROW} state={state} env={env({ scheduled: new Set(['a1\ne1']) })} />);
    expect(stacked.container.querySelector('.mail-pick-shield')).toBeTruthy();
  });

  it('opens a file from its chip, and runs the quick actions', () => {
    fake.records.set('e1', { ...EMAIL, hasAttachment: true, attachments: [{ partId: '2', blobId: 'b2', name: 'report.pdf', type: 'application/pdf', size: 2048, disposition: 'attachment' }] });
    const openFile = vi.fn();
    const run = vi.fn();
    const state = { active: false, selected: false, toggle: () => undefined };
    const { container } = render(<MailRow item={ROW} state={state} env={env({ openFile, run, hoverActions: ['archive', 'read'] })} />);
    const chip = container.querySelector('.mail-file-chip');
    expect(chip?.textContent).toBe('report.pdf');
    fireEvent.click(chip as Element);
    expect(openFile).toHaveBeenCalledWith('a1', expect.objectContaining({ blobId: 'b2' }));
    const buttons = [...container.querySelectorAll('.mail-row-hover-btn')];
    expect(buttons.map((button) => button.getAttribute('title'))).toEqual([t('mail.action.archive'), t('mail.action.markUnread')]);
    fireEvent.click(buttons[0] as Element);
    expect(run).toHaveBeenCalledWith('archive', ROW, expect.anything());
    // Opening a file or a quick action doesn't open the row.
    expect(openFile).toHaveBeenCalledTimes(1);
  });

  it('marks a conversation with a reply being written as Draft', () => {
    fake.records.set('e1', { ...EMAIL, threadId: 't1' });
    fake.records.set('t1', { id: 't1', emailIds: ['e1', 'd1'] });
    fake.records.set('d1', { id: 'd1', threadId: 't1', mailboxIds: { drafts: true }, keywords: { $draft: true, $seen: true }, subject: 'Re: Budget', receivedAt: '2026-12-09T11:00:00Z' });
    const state = { active: false, selected: false, toggle: () => undefined };
    const { container } = render(<MailRow item={ROW} state={state} env={env({ conversations: true })} />);
    expect(container.querySelector('.mail-draft')).toBeTruthy();
  });
});
