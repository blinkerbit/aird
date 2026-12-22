// An encrypted (PGP/MIME) message's own parts aren't files: the list row shows
// "🔒 Encrypted" and no encrypted.asc chip; other mail keeps its chips, and so
// does everything with the e2ee flag off. The reader's fallback for mail that
// didn't open offers the encrypted payload, not the control part.
import { cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Email, EmailBodyPart } from '../data/types';
import type { GridRowItem } from '../list/MailGrid';
import type { RowEnv } from '../list/MailRow';

const world = vi.hoisted(() => ({ flag: true, records: new Map<string, unknown>() }));

vi.mock('./lib', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), e2eeFlag: () => world.flag }));
vi.mock('@engine', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRow: (_where: unknown, id: string | null | undefined) => (id ? (world.records.get(id) ?? null) : null),
  getEngine: () => ({ record: (_where: unknown, id: string) => ({ value: world.records.get(id), peek: () => world.records.get(id) }) }),
}));

const { MailRow } = await import('../list/MailRow');
const { isPgpPart, pgpPayload, withoutPgpParts } = await import('./chips');
const { forgetRows } = await import('./rows');

const ROW: GridRowItem = { kind: 'row', key: 'a1\ne1', account: 'a1', id: 'e1', slot: 0, index: 0, expandable: false, expanded: false };

const PGP: EmailBodyPart[] = [
  { partId: '1', blobId: 'b-control', type: 'application/pgp-encrypted', size: 10, name: null },
  { partId: '2', blobId: 'b-sealed', type: 'application/octet-stream', size: 2000, name: 'encrypted.asc' },
];
const PDF: EmailBodyPart = { partId: '2', blobId: 'b-pdf', type: 'application/pdf', size: 5000, name: 'budget.pdf' };

const EMAIL: Email = {
  id: 'e1',
  threadId: 't1',
  mailboxIds: { inbox: true },
  keywords: { $seen: true },
  subject: 'Plum report',
  from: [{ name: 'Ben', email: 'ben@example.com' }],
  receivedAt: '2026-12-09T10:00:00Z',
  preview: '',
  hasAttachment: true,
  size: 4000,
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
  showFolders: false,
  folderName: () => null,
  currentFolder: null,
  hoverActions: [],
  hoverStyle: 'inline',
  now: Date.UTC(2026, 11, 10, 12),
  run: () => undefined,
  openFile: () => undefined,
  ...patch,
});

const STATE = { active: false, selected: false, toggle: () => undefined };
const fileChips = (container: Element) => [...container.querySelectorAll('.mail-file-chip')].map((chip) => chip.textContent);

beforeEach(() => {
  world.flag = true;
  forgetRows();
});
afterEach(() => {
  cleanup();
  world.records.clear();
});

describe('the list row of encrypted mail', () => {
  it('shows 🔒 Encrypted, not the PGP parts as file chips, in every row shape', () => {
    world.records.set('e1', { ...EMAIL, attachments: PGP });
    for (const patch of [{}, { shape: 'oneline' as const }]) {
      const { container, unmount } = render(<MailRow item={ROW} state={STATE} env={env(patch)} />);
      expect(fileChips(container)).toEqual([]);
      expect(container.textContent).not.toContain('encrypted.asc');
      expect(container.querySelector('.mail-e2ee-preview')?.textContent).toBe('🔒 Encrypted');
      expect(container.querySelector('.mail-row-icon[title="Has attachments"]')).toBeNull();
      unmount();
    }
  });

  it('keeps the chips of other mail, and of everything with the flag off', () => {
    world.records.set('e1', { ...EMAIL, preview: 'Numbers for Q1', attachments: [PDF] });
    const plain = render(<MailRow item={ROW} state={STATE} env={env()} />);
    expect(fileChips(plain.container)).toEqual(['budget.pdf']);
    expect(plain.container.querySelector('.mail-row-icon[title="Has attachments"]')).not.toBeNull();
    plain.unmount();
    world.flag = false;
    world.records.set('e1', { ...EMAIL, attachments: PGP });
    const off = render(<MailRow item={ROW} state={STATE} env={env()} />);
    expect(fileChips(off.container)).toContain('encrypted.asc');
  });
});

describe('PGP/MIME parts', () => {
  it('are the control part and the encrypted payload', () => {
    expect(PGP.map(isPgpPart)).toEqual([true, true]);
    expect(isPgpPart({ type: 'application/octet-stream', name: 'msg.pgp' })).toBe(true);
    expect(isPgpPart({ type: 'application/octet-stream', name: 'setup.exe' })).toBe(false);
    expect(isPgpPart(PDF)).toBe(false);
  });

  it('leave a row only when the message is PGP/MIME', () => {
    expect(withoutPgpParts({ attachments: PGP }, [...PGP])).toEqual([]);
    expect(withoutPgpParts({ attachments: [...PGP, PDF] }, [...PGP, PDF])).toEqual([PDF]);
    const lone = [{ ...PGP[1]! }];
    expect(withoutPgpParts({ attachments: lone }, lone)).toBe(lone);
  });

  it('the reader offers only the encrypted payload when it did not open', () => {
    expect(pgpPayload(PGP)).toEqual([PGP[1]]);
    expect(pgpPayload(null)).toEqual([]);
  });
});
