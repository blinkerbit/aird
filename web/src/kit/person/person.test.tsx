// The person card: picture, name, address, presence (or a reference peek's
// own wording for it), a status line, buttons (under the content or right
// under the name), and a greyed card for someone who can't be reached.
import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { PersonCard, PersonName } from './index';

describe('PersonCard', () => {
  it('shows the name, the address and the presence', () => {
    render(<PersonCard person={{ name: 'Ben Brooks', email: 'ben@example.com', username: 'ben' }} presence="online" status="@ben" />);
    expect(screen.getByText('Ben Brooks')).toBeTruthy();
    expect(screen.getByText('ben@example.com')).toBeTruthy();
    expect(screen.getByText('Online')).toBeTruthy();
    expect(screen.getByText('@ben')).toBeTruthy();
  });

  it('says the presence in its own words when asked, and marks online', () => {
    render(<PersonCard person={{ name: 'Ben' }} presence="online" presenceText="Online now" />);
    const line = screen.getByText('Online now');
    expect(line.className).toContain('text-fg-success');
    expect(screen.queryByText('Online')).toBeNull();
  });

  it('runs a button’s work, with the button showing it is busy', async () => {
    let finish: () => void = () => undefined;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(<PersonCard person={{ name: 'Ben' }} actions={[{ id: 'message', label: 'Message', icon: 'message', run }]} />);
    const button = screen.getByRole('button', { name: 'Message' });
    fireEvent.click(button);
    expect(run).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('true'));
    finish();
    await waitFor(() => expect(button.getAttribute('aria-busy')).not.toBe('true'));
  });

  it('puts the buttons right under the name when asked, before the content', () => {
    const { container } = render(
      <PersonCard person={{ name: 'Ben' }} actions={[{ id: 'call', label: 'Call', run: () => undefined }]} actionsFirst>
        <p>Shared lists</p>
      </PersonCard>,
    );
    const card = container.querySelector('.kit-person-card')!;
    const order = [...card.children].map((child) => (child.classList.contains('kit-person-actions') ? 'buttons' : child.textContent));
    // The avatar's initial, then the name.
    expect(order).toEqual(['BBen', 'buttons', 'Shared lists']);
  });

  it('greys a card for someone who can’t be reached', () => {
    const { container } = render(<PersonCard person={{ name: 'Lakshmi' }} muted />);
    const card = container.querySelector('.kit-person-card')!;
    expect(card.hasAttribute('data-muted')).toBe(true);
    expect(card.className).toContain('opacity-60');
  });
});

describe('PersonName', () => {
  it('renders a name', () => {
    render(<PersonName person={{ name: 'Ben Brooks', email: 'ben@example.com' }} />);
    expect(screen.getByText('Ben Brooks')).toBeTruthy();
  });
});
