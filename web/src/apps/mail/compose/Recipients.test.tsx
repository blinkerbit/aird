import { fireEvent, render, screen, within } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '@contracts/wire.generated';
import { setSetting, t } from '@shell';
import type { Recipient } from './model';
import { Recipients, freshRecipients, knownMatches, mergeSuggestions, type RecipientField } from './Recipients';

const me = { mail: { primary: 'me@x.example', shared: [{ address: 'sales@x.example', name: 'Sales' }] }, user: { displayName: 'Me' } } as unknown as Me;

beforeEach(async () => {
  await setSetting('mail.recent_recipients', [{ name: 'Ana Lima', email: 'ana@y.example' }, { email: 'salvo@z.example' }]);
});

describe('recipient suggestions', () => {
  it('offers people written to lately, then the shared mailboxes, by name or address', () => {
    expect(knownMatches('sal', me)).toEqual([
      { email: 'salvo@z.example', source: 'recent' },
      { name: 'Sales', email: 'sales@x.example', source: 'shared' },
    ]);
    expect(knownMatches('LIMA', me)).toEqual([{ name: 'Ana Lima', email: 'ana@y.example', source: 'recent' }]);
  });

  it('lists nobody twice, and nobody already added', () => {
    const known = [{ name: 'Ana Lima', email: 'ana@y.example', source: 'recent' as const }];
    const contacts = [
      { name: 'Ana L.', email: 'ANA@y.example', source: 'contact' as const },
      { name: 'Bo', email: 'bo@y.example', source: 'contact' as const },
      { name: 'Cy', email: 'cy@y.example', source: 'contact' as const },
    ];
    expect(mergeSuggestions(known, contacts, [{ email: 'Cy@y.example' }]).map((item) => item.email)).toEqual(['ana@y.example', 'bo@y.example']);
  });

  it('adds each person once, the first spelling kept', () => {
    expect(freshRecipients([{ email: 'Bo@y.example' }, { email: 'bo@y.example' }, { email: 'ana@y.example' }], [{ email: 'ANA@y.example' }])).toEqual([{ email: 'Bo@y.example' }]);
  });
});

describe('recipient chips', () => {
  const onMove = vi.fn<(recipient: Recipient, from: RecipientField, into: RecipientField) => void>();

  function Field({ start = [] }: Readonly<{ start?: readonly Recipient[] }>) {
    const [value, setValue] = useState<readonly Recipient[]>(start);
    return <Recipients label={t('mail.compose.to')} field="to" value={value} onChange={setValue} onMove={onMove} ownDomains={new Set(['x.example'])} />;
  }

  const chips = () => within(screen.getByRole('list', { name: t('mail.compose.to') })).queryAllByRole('listitem').filter((item) => item.classList.contains('mail-chip'));
  const input = () => screen.getByRole('combobox', { name: t('mail.compose.to') });

  it('turns typed and pasted addresses into chips, each person once', () => {
    render(<Field />);
    fireEvent.input(input(), { target: { value: 'ana@y.example; bo@x.example, ANA@y.example,' } });
    expect(chips().map((chip) => chip.title)).toEqual(['ana@y.example', 'bo@x.example']);
    // Outside my domains: marked.
    expect(chips()[0]?.classList.contains('mail-chip-external')).toBe(true);
    const pasted = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(pasted, { clipboardData: { getData: () => 'Cy <cy@z.example>, "Doe, J" <j@z.example>\nbo@x.example' } });
    fireEvent(input(), pasted);
    expect(chips().map((chip) => chip.title)).toEqual(['ana@y.example', 'bo@x.example', 'Cy <cy@z.example>', '"Doe, J" <j@z.example>']);
  });

  it('edits a chip, removes it, or moves it to Cc from its menu', async () => {
    render(<Field start={[{ name: 'Ana', email: 'ana@y.example' }, { email: 'bo@x.example' }]} />);
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.recipientMenu', { name: 'Ana' }) }));
    fireEvent.click(await screen.findByRole('menuitem', { name: t('mail.compose.moveCc') }));
    expect(onMove).toHaveBeenCalledWith({ name: 'Ana', email: 'ana@y.example' }, 'to', 'cc');

    fireEvent.dblClick(screen.getByRole('button', { name: t('mail.compose.recipientMenu', { name: 'Ana' }) }));
    expect((input() as HTMLInputElement).value).toBe('Ana <ana@y.example>');
    expect(chips()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: t('mail.compose.removeRecipient', { name: 'bo@x.example' }) }));
    expect(chips()).toHaveLength(0);
  });
});
