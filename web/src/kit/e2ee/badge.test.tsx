// The E2EE badge follows its space's status signal and says plainly what it
// means; public items offer "Make private and encrypt".
import { signal } from '@preact/signals';
import { act, fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import type { SpaceStatus } from '@lib/e2ee/types';
import { t } from '@lib/i18n';
import { describeStatus, E2EEBadge, waitingNames } from './badge';

const status = (patch: Partial<SpaceStatus>): SpaceStatus => ({ e2e: false, ready: false, waiting: [], epoch: 0, ...patch });

describe('describeStatus', () => {
  it('says end-to-end when the space is', () => {
    expect(describeStatus(status({ e2e: true, ready: true, epoch: 3 }), false)).toMatchObject({ tone: 'on', label: 'End-to-end' });
  });

  it('names who it waits for, three at most', () => {
    expect(describeStatus(status({ waiting: ['ana', 'ben'] }), false).label).toBe('Not end-to-end yet: waiting for ana, ben');
    const many = describeStatus(status({ waiting: ['ana', 'ben', 'cy', 'dee', 'eli'] }), false, (user) => user.toUpperCase());
    expect(many).toMatchObject({ tone: 'waiting', label: 'Not end-to-end yet: waiting for ANA, BEN, CY and 2 more' });
    expect(many.detail).toBe('This becomes end-to-end once ANA, BEN, CY and 2 more turn on encryption.');
    expect(describeStatus(status({ waiting: ['cleo'] }), false).detail).toBe('This becomes end-to-end once cleo turns on encryption.');
  });

  it('shows starting once everyone is ready but no device has locked it yet', () => {
    expect(describeStatus(status({ ready: true }), false).tone).toBe('waiting');
    expect(describeStatus(status({ ready: true }), false).label).toBe(t('keys.badge.starting'));
  });

  it('marks public items, whatever the status', () => {
    expect(describeStatus(status({ e2e: true }), true)).toMatchObject({ tone: 'public', label: 'Public: not end-to-end' });
  });

  it('turns errors into problems or waiting', () => {
    expect(describeStatus(status({ error: 'key_change' }), false).tone).toBe('problem');
    expect(describeStatus(status({ error: 'not_member' }), false).label).toBe("You're not in this anymore");
    expect(describeStatus(status({ error: 'no_key' }), false)).toMatchObject({ tone: 'waiting', label: 'Waiting for keys from someone here' });
  });

  it('is "Not end-to-end" with no status', () => {
    expect(describeStatus(null, false)).toMatchObject({ tone: 'off', label: 'Not end-to-end' });
  });

  it('waitingNames keeps short lists whole', () => {
    expect(waitingNames(['a', 'b', 'c'])).toBe('a, b, c');
  });
});

describe('E2EEBadge', () => {
  it('follows its status signal', async () => {
    const live = signal(status({ waiting: ['ben'] }));
    render(<E2EEBadge status={live} />);
    const badge = screen.getByRole('status');
    expect(badge.dataset['tone']).toBe('waiting');
    expect(badge.textContent).toContain('waiting for ben');
    await act(() => {
      live.value = status({ e2e: true, ready: true, epoch: 1 });
    });
    expect(screen.getByRole('status').dataset['tone']).toBe('on');
    expect(screen.getByRole('status').textContent).toContain('End-to-end');
  });

  it('is focusable so its explanation reaches the keyboard', () => {
    render(<E2EEBadge status={status({ e2e: true })} />);
    const badge = screen.getByRole('status');
    expect(badge.tabIndex).toBe(0);
    expect(badge.classList.contains('is-on')).toBe(true);
  });

  it('compact keeps only the icon, with the words as its name', () => {
    render(<E2EEBadge status={status({ e2e: true })} compact />);
    const badge = screen.getByRole('status');
    expect(badge.getAttribute('aria-label')).toBe('End-to-end');
    expect(badge.querySelector('.e2ee-badge-text')).toBeNull();
  });

  it('offers "Make private and encrypt" on public items', () => {
    const makePrivate = vi.fn();
    render(<E2EEBadge public status={null} onMakePrivate={makePrivate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Make private and encrypt' }));
    expect(makePrivate).toHaveBeenCalledOnce();
  });

  it('has no button on public items nobody can change', () => {
    render(<E2EEBadge public />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
