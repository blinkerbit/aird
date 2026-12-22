// The app's slot for the peek and viewer: it counts as the host at once (no
// second host gets mounted) and loads the host's chunk when a chip asks.
import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import { RefChip } from '@kit/ref';
import { fakeItem, setupFakeRefs, type FakeRefs } from '@kit/ref/testing';
import { RefHostSlot } from './refs-host';

let refs: FakeRefs | null = null;

afterEach(() => {
  refs?.cleanup();
  refs = null;
});

describe('RefHostSlot', () => {
  it('draws nothing until a chip opens its peek, then the peek', async () => {
    refs = setupFakeRefs({ items: [fakeItem('groceries', 'Groceries')] });
    const { container } = render(
      <>
        <RefChip token={{ kind: 'list', name: 'groceries' }} />
        <RefHostSlot />
      </>,
    );
    expect(container.querySelector('.kit-ref-peek')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'List Groceries' }));
    expect(await screen.findByTestId('fake-peek')).toBeTruthy();
    expect(document.querySelectorAll('[data-ref-host]')).toHaveLength(0);
  });
});
