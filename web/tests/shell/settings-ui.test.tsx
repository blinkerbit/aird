// The settings frame on a wide screen: pages listed beside the open one.
import { act, render, screen } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { markSaved, SettingsFrame, SettingsGroup } from '@shell/parts/settings';

const pages = [
  { id: 'security', icon: 'shield', label: 'Security' },
  { id: 'devices', icon: 'monitor', label: 'Devices' },
];

const page = (id: string) => (
  <SettingsGroup title={`${id} group`} hint="A hint">
    <p>{`${id} body`}</p>
  </SettingsGroup>
);

describe('SettingsFrame on a wide screen', () => {
  it('opens the first page when the URL names none, and lists every page', () => {
    render(<SettingsFrame title="Profile" base="/profile" pages={pages} page={null} render={page} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Security' })).toBeTruthy();
    expect(screen.getByText('security body')).toBeTruthy();
    const links = screen.getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/profile/security', '/profile/devices']);
    expect(links[0]?.getAttribute('aria-current')).toBe('page');
    expect(links[1]?.getAttribute('aria-current')).toBeNull();
    expect(document.title).toBe('Security · Profile');
  });

  it('opens the page the URL names, and its group has a labelled region', () => {
    render(<SettingsFrame title="Profile" base="/profile" pages={pages} page="devices" render={page} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Devices' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'devices group' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Devices' }).getAttribute('aria-current')).toBe('page');
  });

  it('shows a way out only when given one, and a Saved note after a save', () => {
    const { rerender } = render(<SettingsFrame title="Profile" base="/profile" pages={pages} page={null} render={page} />);
    expect(screen.queryByRole('button', { name: 'Back to mail' })).toBeNull();
    rerender(<SettingsFrame title="Mail settings" base="/mail/settings" pages={pages} page={null} render={page} exit={{ url: '/mail', label: 'Back to mail', icon: 'mail' }} class="mail-settings" />);
    expect(screen.getAllByRole('button', { name: 'Back to mail' }).length).toBeGreaterThan(0);
    expect(document.querySelector('.settings-screen.mail-settings')).toBeTruthy();

    expect(screen.getByRole('status').textContent).toBe('');
    act(() => markSaved());
    expect(screen.getByRole('status').textContent).toContain('Saved');
  });
});
