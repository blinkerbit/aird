import { act, fireEvent, render } from '@testing-library/preact';
import { describe, expect, it } from 'vitest';
import { Avatar, pictureAddress, pictureChanged } from './index';

const shown = (root: ParentNode): string | null => root.querySelector('img')?.getAttribute('src') ?? null;

describe('changed pictures', () => {
  it('loads a changed picture and keeps it', () => {
    const asha = { username: 'asha', name: 'Asha', avatarUrl: '/api/avatar/asha' };
    const { container, unmount } = render(
      <>
        <Avatar person={asha} />
        <Avatar person={{ username: 'ben', avatarUrl: '/api/avatar/ben' }} />
      </>,
    );
    expect(shown(container)).toBe('/api/avatar/asha');
    act(() => pictureChanged('/api/avatar/asha', '17-2048'));
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['/api/avatar/asha?v=17-2048', '/api/avatar/ben']);
    unmount();
    expect(shown(render(<Avatar person={asha} />).container)).toBe('/api/avatar/asha?v=17-2048');
    expect(pictureAddress('/api/avatar/asha')).toBe('/api/avatar/asha?v=17-2048');
  });

  it('shows initials when a picture fails, and tries again once it has changed', () => {
    const { container } = render(<Avatar person={{ username: 'cleo', name: 'Cleo Chen', avatarUrl: '/api/avatar/cleo' }} />);
    fireEvent.error(container.querySelector('img')!);
    expect(shown(container)).toBeNull();
    expect(container.textContent).toBe('CC');
    act(() => pictureChanged('/api/avatar/cleo', '18-99'));
    expect(shown(container)).toBe('/api/avatar/cleo?v=18-99');
  });

  it('has no picture without an address', () => {
    const { container } = render(<Avatar person={{ username: '', name: 'Trip', avatarUrl: '' }} />);
    expect(shown(container)).toBeNull();
    expect(container.textContent).toBe('T');
  });
});
