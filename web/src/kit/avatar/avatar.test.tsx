// Avatar rings (Blinks) and the avatar as a button, or as a pointer-only
// press inside a row that is already one control.
import { fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { Avatar } from './index';

const ben = { username: 'ben', name: 'Ben' };

describe('avatar', () => {
  it('draws a coloured ring for something new and a grey one once seen', () => {
    const { container, rerender } = render(<Avatar person={ben} ring="new" />);
    expect(container.querySelector('.kit-avatar-ring.kit-avatar-ring-new')).not.toBeNull();
    rerender(<Avatar person={ben} ring="seen" />);
    expect(container.querySelector('.kit-avatar-ring-seen')).not.toBeNull();
    rerender(<Avatar person={ben} />);
    expect(container.querySelector('.kit-avatar-ring')).toBeNull();
    expect(screen.getByRole('img', { name: 'Ben' })).toBeTruthy();
  });

  it('is a button with its own name when it has onClick', () => {
    const onClick = vi.fn();
    render(<Avatar person={ben} ring="new" onClick={onClick} actionLabel="Blinks from Ben" />);
    fireEvent.click(screen.getByRole('button', { name: 'Blinks from Ben' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('takes pointer presses only inside a row, without opening the row', () => {
    const onClick = vi.fn();
    const onRow = vi.fn();
    const { container } = render(
      <div role="option" aria-selected="false" tabIndex={0} onClick={onRow}>
        <Avatar person={ben} ring="new" onClick={onClick} pointerOnly label="" />
      </div>,
    );
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.click(container.querySelector('.kit-avatar-action')!);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onRow).not.toHaveBeenCalled();
  });
});
