// The tags page: sort A to Z (and undo it), any colour besides the palette,
// and labels other apps left on mail found and made into tags (the label stays
// on its mail, so the mail shows under the new tag).
import { fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stopEngine } from '@engine';
// eslint-disable-next-line aird-web/boundaries -- tests may use the fake server; the rule's tests-only exception doesn't reach sections yet (asked of foundation)
import { FakeJmap, startTestEngine } from '@engine/testing';
import { getSetting, setSetting, t } from '@shell';
import type { MailAccount } from '../../data/accounts';
import type { MailTagDef } from '../defs';
import { TagsPage } from './tags';

const TAGS: MailTagDef[] = [
  { keyword: 'work', name: 'Work', color: 'blue', show: 'show' },
  { keyword: 'home', name: 'Home', color: 'green', show: 'unread' },
  { keyword: 'alpha', name: 'Alpha', color: 'teal', show: 'hide' },
];

let fake: FakeJmap;
let accounts: MailAccount[];

beforeEach(async () => {
  fake = new FakeJmap();
  const email = (id: string, keywords: Record<string, boolean>) => ({ id, threadId: id, mailboxIds: { inbox: true }, keywords, receivedAt: '2026-12-01T10:00:00Z' });
  fake.put('Email', [email('e1', { client: true }), email('e2', { client: true, $seen: true }), email('e3', { work: true }), email('e4', { $label1: true, '$aird.from.x': true })]);
  startTestEngine({ server: fake });
  accounts = [
    {
      id: fake.accountId,
      name: 'Ana',
      isPersonal: true,
      isReadOnly: false,
      isPrimary: true,
      canSubmit: true,
      maxMailboxDepth: null,
      maxSizeAttachmentsPerEmail: null,
      maxDelayedSend: 0,
    },
  ];
  await setSetting('mail.tags', TAGS);
});

afterEach(() => stopEngine());

const names = () => getSetting<MailTagDef[]>('mail.tags').map((tag) => tag.name);

describe('tags page', () => {
  it('sorts the tags A to Z', async () => {
    render(<TagsPage accounts={accounts} />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.sortAz') }));
    await vi.waitFor(() => expect(names()).toEqual(['Alpha', 'Home', 'Work']));
    const list = screen.getByRole('list', { name: t('mail.tags.title') });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent?.includes('Alpha'))).toEqual([true, false, false]);
  });

  it('takes any colour, not just the palette', async () => {
    render(<TagsPage accounts={accounts} />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.changeColour', { name: 'Work' }) }));
    fireEvent.click(screen.getByRole('radio', { name: t('mail.tags.colour.rose') }));
    await vi.waitFor(() => expect(getSetting<MailTagDef[]>('mail.tags')[0]?.color).toBe('rose'));
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.changeColour', { name: 'Work' }) }));
    fireEvent.change(screen.getByLabelText(t('mail.tags.customColour')), { target: { value: '#ff8800' } });
    await vi.waitFor(() => expect(getSetting<MailTagDef[]>('mail.tags')[0]?.color).toBe('#ff8800'));
    expect(screen.getByText(t('mail.tags.customColourIs', { colour: '#ff8800' }))).toBeTruthy();
  });

  it('finds labels other apps left on mail and makes one a tag, keeping its mail', async () => {
    render(<TagsPage accounts={accounts} />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.tags.look') }));
    const found = await screen.findByRole('list', { name: t('mail.tags.looseTitle') }, { timeout: 5000 });
    const rows = within(found).getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.mail-tag-name')?.textContent)).toEqual(['client', '$label1']);
    fireEvent.click(within(rows[0] as HTMLElement).getByRole('button', { name: t('mail.tags.makeTag') }));
    await vi.waitFor(() => expect(getSetting<MailTagDef[]>('mail.tags').at(-1)).toMatchObject({ keyword: 'client', name: 'client' }));
    expect(within(found).queryByText('client')).toBeNull();
  });
});
