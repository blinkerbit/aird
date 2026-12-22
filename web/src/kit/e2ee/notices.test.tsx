// The banner (hidden 14 days by "Not now", never when required), the locked
// notice, and the key-change warning.
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeStored } from '@lib/storage';
import { BANNER_HIDE_DAYS, bannerHidden, E2EEBanner, hideBanner } from './banner';
import { KeyChangeWarning, safetyHref } from './key-change';
import { APPROVE_HREF, LockedNotice, SETUP_HREF } from './locked';

afterEach(() => {
  removeStored('keys.banner.hiddenUntil');
});

describe('E2EEBanner', () => {
  it('turns on from the banner', () => {
    const turnOn = vi.fn();
    render(<E2EEBanner onTurnOn={turnOn} />);
    expect(screen.getByRole('complementary', { name: 'End-to-end encryption' }).textContent).toContain('Turn on end-to-end encryption');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(turnOn).toHaveBeenCalledOnce();
  });

  it('"Not now" hides it for 14 days', () => {
    const dismissed = vi.fn();
    const { unmount } = render(<E2EEBanner onTurnOn={() => undefined} onDismiss={dismissed} />);
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(dismissed).toHaveBeenCalledOnce();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(bannerHidden()).toBe(true);
    unmount();
    render(<E2EEBanner onTurnOn={() => undefined} />);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('comes back after the 14 days', () => {
    const now = Date.UTC(2026, 11, 20);
    hideBanner(now);
    expect(bannerHidden(now + (BANNER_HIDE_DAYS - 1) * 86_400_000)).toBe(true);
    expect(bannerHidden(now + BANNER_HIDE_DAYS * 86_400_000 + 1)).toBe(false);
  });

  it('when required, says so and has no "Not now", even if hidden before', () => {
    hideBanner();
    render(<E2EEBanner onTurnOn={() => undefined} required />);
    expect(screen.getByRole('complementary').textContent).toContain('Please turn on end-to-end encryption');
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull();
  });
});

describe('LockedNotice', () => {
  it('links a locked device to the approve screen', () => {
    render(<LockedNotice />);
    expect(screen.getByRole('note').textContent).toContain('This needs your keys');
    expect(screen.getByRole('link', { name: 'Approve this device' }).getAttribute('href')).toBe(APPROVE_HREF);
  });

  it('links to setup when encryption is off', () => {
    render(<LockedNotice reason="off" />);
    expect(screen.getByRole('link', { name: 'Turn on' }).getAttribute('href')).toBe(SETUP_HREF);
  });

  it('has nothing to press while it waits for keys', () => {
    render(<LockedNotice reason="no_key" />);
    expect(screen.getByRole('note').textContent).toContain('Waiting for keys from someone here');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('tells the Android app to use the browser', () => {
    render(<LockedNotice reason="required-app-update" compact />);
    expect(screen.getByRole('note').textContent).toContain('Open in your browser to see this');
  });

  it('lets a section handle the action itself', () => {
    const action = vi.fn();
    render(<LockedNotice onAction={action} />);
    fireEvent.click(screen.getByRole('link', { name: 'Approve this device' }));
    expect(action).toHaveBeenCalledOnce();
  });
});

describe('KeyChangeWarning', () => {
  it('names the person and links to their safety number', () => {
    render(<KeyChangeWarning user="ben" name="Ben Berg" />);
    expect(screen.getByRole('alert').textContent).toContain("Ben Berg's keys changed.");
    expect(screen.getByRole('link', { name: 'Check safety number' }).getAttribute('href')).toBe(safetyHref('ben'));
    expect(safetyHref('ben')).toBe('/profile/security?safety=ben');
  });

  it('"I checked" clears it', () => {
    const dismiss = vi.fn();
    render(<KeyChangeWarning user="ben" onDismiss={dismiss} />);
    expect(screen.getByRole('alert').textContent).toContain("ben's keys changed.");
    fireEvent.click(screen.getByRole('button', { name: 'I checked' }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('can leave out the check link beside the number', () => {
    const check = vi.fn();
    const { unmount } = render(<KeyChangeWarning user="ben" onCheck={check} />);
    fireEvent.click(screen.getByRole('link', { name: 'Check safety number' }));
    expect(check).toHaveBeenCalledOnce();
    unmount();
    render(<KeyChangeWarning user="ben" hideCheck />);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
