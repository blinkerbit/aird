// Sealed titles in references (end-to-end): chips, peeks and "Linked from"
// open them on the device with the place's space, show '…' until then and
// '🔒' when they can't; opened titles go into the device's search; sealed
// shares open with their place's key. lib/e2ee is a small stand-in here.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedRef } from '@contracts/refs';
import { RefChip } from './chip';
import { RefHost } from './host';
import { forgetOpened, isSealedText, LOCKED, openedText, openSharedCopy, sealedWhere } from './sealed';
import { fakeItem, setupFakeRefs, type FakeRefs } from './testing';

const SEALED = `e2e1.3.${'A'.repeat(16)}.${'B'.repeat(40)}`;
const OTHER = `e2e1.3.${'C'.repeat(16)}.${'D'.repeat(40)}`;

const fake = vi.hoisted(() => ({
  opened: new Map<string, string>(),
  calls: [] as Array<{ space: string; field: string; sealed: string }>,
  searched: [] as unknown[],
  json: new Map<string, unknown>(),
}));

vi.mock('@lib/e2ee', async () => {
  const { signal: makeSignal } = await import('@preact/signals');
  const state = makeSignal('on');
  return {
    e2ee: { state, me: makeSignal(null), deviceId: makeSignal('dev') },
    space: (id: string) => ({
      id,
      open: (field: string, sealed: string) => {
        fake.calls.push({ space: id, field, sealed });
        const text = fake.opened.get(`${id}|${field}|${sealed}`);
        return text === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(text);
      },
      openJSON: (field: string, sealed: string) => {
        const value = fake.json.get(`${id}|${field}|${sealed}`);
        return value === undefined ? Promise.reject(new Error('no_key')) : Promise.resolve(value);
      },
    }),
    openSafe: async (handle: { open(field: string, sealed: string): Promise<string> }, field: string, value: string) => {
      try {
        return await handle.open(field, value);
      } catch {
        return '🔒';
      }
    },
    search: {
      put: (doc: unknown) => {
        fake.searched.push(doc);
        return Promise.resolve();
      },
    },
  };
});

let refs: FakeRefs | null = null;

function sealedItem(name: string, title: string, more: Partial<ResolvedRef> & { space?: string; field?: string } = {}): ResolvedRef {
  const where = { space: `list:${name}`, field: 'title', ...more };
  const item: ResolvedRef = { ...fakeItem(name, title), ...where };
  return item;
}

beforeEach(() => {
  fake.opened.clear();
  fake.calls.length = 0;
  fake.searched.length = 0;
  fake.json.clear();
  forgetOpened();
});

afterEach(() => {
  refs?.cleanup();
  refs = null;
});

describe('sealed titles', () => {
  it('knows the sealed form and where it opens', () => {
    expect(isSealedText(SEALED)).toBe(true);
    expect(isSealedText('Groceries')).toBe(false);
    expect(sealedWhere({ title: SEALED, space: 'list:a', field: 'title' })).toEqual({ space: 'list:a', field: 'title' });
    expect(sealedWhere({ title: SEALED })).toBeNull();
    expect(openedText({ title: SEALED })).toBe(LOCKED);
    expect(openedText({ title: 'Plain' })).toBe('Plain');
  });

  it('a chip opens its sealed title with the place’s space and puts it in search', async () => {
    fake.opened.set(`list:abc|title|${SEALED}`, 'Groceries');
    refs = setupFakeRefs({ items: [sealedItem('abc', SEALED)] });
    render(<RefChip token={{ kind: 'list', name: 'abc' }} />);
    const chip = await screen.findByRole('button', { name: 'List Groceries' });
    expect(chip.textContent).toContain('Groceries');
    expect(chip.textContent).not.toContain('e2e1');
    expect(fake.calls).toEqual([{ space: 'list:abc', field: 'title', sealed: SEALED }]);
    await waitFor(() => expect(fake.searched).toHaveLength(1));
    expect(fake.searched[0]).toMatchObject({ id: 'refs:list:abc', space: 'list:abc', kind: 'refs', title: 'Groceries', url: '/r/list/abc' });
  });

  it('shows a lock when this device can’t open it, never the ciphertext', async () => {
    refs = setupFakeRefs({ items: [sealedItem('abc', OTHER)] });
    render(<RefChip token={{ kind: 'list', name: 'abc' }} />);
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain(LOCKED));
    expect(screen.getByRole('button').textContent).not.toContain('e2e1');
  });

  it('a line shows the first line of its opened text', async () => {
    fake.opened.set(`list:L1|item:i1:text|${SEALED}`, 'Buy tickets\nand the hotel');
    refs = setupFakeRefs({ items: [sealedItem('abc', SEALED, { space: 'list:L1', field: 'item:i1:text' })] });
    render(<RefChip token={{ kind: 'list', name: 'abc' }} />);
    const chip = await screen.findByRole('button', { name: 'List Buy tickets' });
    expect(chip.textContent).not.toContain('hotel');
  });

  it('the peek shows the opened title too', async () => {
    fake.opened.set(`list:abc|title|${SEALED}`, 'Groceries');
    refs = setupFakeRefs({ items: [sealedItem('abc', SEALED)] });
    render(
      <>
        <RefChip token={{ kind: 'list', name: 'abc' }} />
        <RefHost />
      </>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'List Groceries' }));
    const peek = await screen.findByTestId('fake-peek');
    expect(peek.textContent).toBe('Peek of Groceries');
  });

  it('opens a share sealed to its place, keeping the plain parts', async () => {
    fake.json.set(`chat:c1|share:mail:inv|${SEALED}`, { subject: 'Invoice', attachments: [{ name: 'a.pdf', size: 4, type: 'application/pdf' }] });
    const share = { id: 'sh_1', snapshot: { e2e: SEALED, files: [{ size: 4, stored: true }] }, space: 'chat:c1', field: 'share:mail:inv' };
    const opened = await openSharedCopy(share);
    expect(opened.snapshot).toEqual({ subject: 'Invoice', attachments: [{ name: 'a.pdf', size: 4, type: 'application/pdf' }], files: [{ size: 4, stored: true }] });
    const plain = { id: 'sh_2', snapshot: { subject: 'Hi' } };
    expect(await openSharedCopy(plain)).toBe(plain);
  });
});

