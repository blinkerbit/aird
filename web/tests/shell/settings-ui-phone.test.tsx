// The settings frame on a phone: the list of pages first, then one page with a way back.
import { render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { SettingsFrame } from '@shell/parts/settings';

// A 390px-wide phone. Set before the first breakpoint() call, which is lazy.
vi.stubGlobal('matchMedia', (query: string) => ({
  matches: false,
  media: query,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
}));

const pages = [
  { id: 'security', icon: 'shield', label: 'Security' },
  { id: 'devices', icon: 'monitor', label: 'Devices' },
];

describe('SettingsFrame on a phone', () => {
  it('shows the list, not a page, when the URL names none', () => {
    render(<SettingsFrame title="Profile" base="/profile" pages={pages} page={null} render={(id) => <p>{`${id} body`}</p>} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Profile' })).toBeTruthy();
    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(screen.queryByText('security body')).toBeNull();
    expect(screen.queryByRole('button', { name: 'All settings' })).toBeNull();
  });

  it('shows the named page alone, with a way back to the list', () => {
    render(<SettingsFrame title="Profile" base="/profile" pages={pages} page="devices" render={(id) => <p>{`${id} body`}</p>} />);
    expect(screen.getByText('devices body')).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'All settings' })).toBeTruthy();
  });
});
