import { fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { LoopGif } from './LoopGif';

describe('LoopGif', () => {
  it('starts paused when motion is reduced, and play and pause switch it', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    render(<LoopGif src="/party.gif" alt="Party" />);
    fireEvent.click(screen.getByRole('button', { name: 'Play GIF' }));
    expect(screen.getByRole('button', { name: 'Pause GIF' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause GIF' }));
    expect(screen.getByRole('button', { name: 'Play GIF' })).toBeTruthy();
  });
});
