import { describe, expect, it, vi } from 'vitest';
import type { MenuEntry, MenuItem } from '@kit/menu';
import { t } from '@shell';
import { laterMenu, optionsMenu, type OptionsInput } from './menus';

const items = (entries: readonly MenuEntry[]): MenuItem[] => entries.filter((entry): entry is MenuItem => entry.kind === undefined || entry.kind === 'item');
const ids = (entries: readonly MenuEntry[]) => items(entries).map((entry) => entry.id);

const options = (fields: Partial<OptionsInput>): OptionsInput => ({
  plain: false,
  withSignature: true,
  hasSignature: true,
  footerOptional: true,
  withFooter: true,
  receipt: false,
  priority: 'normal',
  dsn: false,
  requireTls: false,
  fileIn: null,
  tags: 0,
  onPlain: vi.fn(),
  onSignature: vi.fn(),
  onFooter: vi.fn(),
  onReceipt: vi.fn(),
  onPriority: vi.fn(),
  onDsn: vi.fn(),
  onRequireTls: vi.fn(),
  onFile: vi.fn(),
  onTags: vi.fn(),
  onTemplate: vi.fn(),
  onSaveTemplate: vi.fn(),
  onDiscard: vi.fn(),
  ...fields,
});

describe('the composer’s options', () => {
  it('offers format, signature, footer, priority, receipt, delivery reports, TLS, filing, tags, templates and discard', () => {
    expect(ids(optionsMenu(options({})))).toEqual(['plain', 'signature', 'footer', 'priority', 'receipt', 'dsn', 'requireTls', 'file', 'tags', 'templates', 'saveTemplate', 'discard']);
    // A locked company footer can't be left off; no signature, nothing to tick.
    const locked = optionsMenu(options({ footerOptional: false, hasSignature: false }));
    expect(ids(locked)).not.toContain('footer');
    expect(items(locked).find((entry) => entry.id === 'signature')?.disabled).toBe(true);
  });

  it('says what is on: plain or rich, priority, filed in a folder', () => {
    const input = options({ plain: true, priority: 'high', fileIn: 'Clients', receipt: true });
    const menu = items(optionsMenu(input));
    expect(menu.find((entry) => entry.id === 'plain')?.label).toBe(t('mail.compose.richText'));
    expect(menu.find((entry) => entry.id === 'file')?.label).toBe(t('mail.compose.filedIn', { folder: 'Clients' }));
    expect(menu.find((entry) => entry.id === 'receipt')?.checked).toBe(true);
    const priority = menu.find((entry) => entry.id === 'priority')?.items as MenuItem[];
    expect(priority.map((entry) => [entry.id, entry.checked])).toEqual([
      ['high', true],
      ['normal', false],
      ['low', false],
    ]);
    priority[2]?.run?.();
    expect(input.onPriority).toHaveBeenCalledWith('low');
  });
});

describe('send later', () => {
  it('lists the presets, their morning when it is night for them, a chosen time, and send with a reminder', () => {
    const send = vi.fn();
    const custom = vi.fn();
    const menu = laterMenu([{ id: 'tomorrowMorning', label: t('mail.later.tomorrowMorning'), at: 1_000 }], { who: 'Ben', at: 2_000 }, send, custom);
    expect(ids(menu)).toEqual(['tomorrowMorning', 'awake', 'custom', 'remind-1', 'remind-3', 'remind-7']);
    const byId = (id: string) => items(menu).find((entry) => entry.id === id);
    expect(byId('awake')?.label).toBe(t('mail.later.whenAwake', { name: 'Ben' }));
    byId('tomorrowMorning')?.run?.();
    byId('awake')?.run?.();
    byId('remind-3')?.run?.();
    byId('custom')?.run?.();
    expect(send.mock.calls).toEqual([[1_000], [2_000], [null, 3]]);
    expect(custom).toHaveBeenCalledOnce();
    expect(ids(laterMenu([], null, send, custom))).toEqual(['custom', 'remind-1', 'remind-3', 'remind-7']);
  });
});
