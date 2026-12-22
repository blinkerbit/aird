// The deleted notice with a kind's own part (Files' "Find by name"), quiet
// cancelled picks, and an all-day event's "Moved to" day.
import { render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import type { RefGoneProps, RefToken } from '@contracts/refs';
import type { RefEntry } from '@lib/refs/resolve';
import { RefStateBody } from './body';
import { isCancel } from './input';
import { liveText } from './labels';
import { fakeItem, fakeListKind } from './testing';

const token: RefToken = { kind: 'list', name: 'groceries' };

function entry(value: RefEntry['value']): RefEntry {
  return { value, at: 1, loading: false, offline: false, failed: false };
}

function FindAgain({ token: shown }: RefGoneProps) {
  return <button type="button">Find {shown.name}</button>;
}

describe('the deleted notice', () => {
  it("shows the kind's own part under it", async () => {
    const def = { ...fakeListKind(), gone: () => Promise.resolve({ default: FindAgain }) };
    render(
      <RefStateBody token={token} entry={entry(fakeItem('groceries', 'Groceries', { state: 'gone', canOpen: false }))} def={def} off={null} fresh mode="peek" onOpenLarge={() => undefined} onClose={() => undefined} />,
    );
    expect(screen.getByText('Deleted list')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Find groceries' })).toBeTruthy();
  });

  it('is the notice alone for kinds without one', () => {
    render(
      <RefStateBody token={token} entry={entry(fakeItem('groceries', 'Groceries', { state: 'gone', canOpen: false }))} def={fakeListKind()} off={null} fresh mode="peek" onOpenLarge={() => undefined} onClose={() => undefined} />,
    );
    expect(screen.getByText('Deleted list')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('picks', () => {
  it('treats an AbortError as a cancel, other errors not', () => {
    expect(isCancel(new DOMException('stop', 'AbortError'))).toBe(true);
    expect(isCancel({ name: 'AbortError' })).toBe(true);
    expect(isCancel(new Error('boom'))).toBe(false);
    expect(isCancel(null)).toBe(false);
  });
});

describe('moved events', () => {
  it('reads a date alone as that day where you are', () => {
    const day = new Intl.DateTimeFormat('en', { weekday: 'short' }).format(new Date(2026, 11, 24));
    const live = liveText({ kind: 'event', name: 'party', state: 'ok', canOpen: true, title: 'Party', live: { start: '2026-12-24', moved: true } });
    expect(live.text).toContain(day);
  });
});
