import { fireEvent, render, screen } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import { LoopGif } from './LoopGif';

function sizedGif(): { readonly img: HTMLImageElement; readonly frame: HTMLElement } {
  const img = document.querySelector<HTMLImageElement>('.chat-gif-img');
  const frame = document.querySelector<HTMLElement>('.chat-gif-frame');
  const canvas = document.querySelector('canvas');
  if (!img || !frame || !canvas) throw new Error('missing gif');
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 80 });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 40 });
  img.getBoundingClientRect = () => new DOMRect(0, 0, 80, 40);
  canvas.getContext = (() => ({ drawImage: () => undefined })) as unknown as typeof canvas.getContext;
  return { img, frame };
}

describe('LoopGif', () => {
  it('starts paused when motion is reduced, and play and pause switch it', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    render(<LoopGif src="/party.gif" alt="Party" />);
    fireEvent.click(screen.getByRole('button', { name: 'Play GIF' }));
    expect(screen.getByRole('button', { name: 'Pause GIF' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause GIF' }));
    expect(screen.getByRole('button', { name: 'Play GIF' })).toBeTruthy();
  });

  it('covers the GIF in place when it pauses and until the restart has loaded', () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))));
    render(<LoopGif src="/party.gif" alt="Party" />);
    const { img, frame } = sizedGif();
    fireEvent.load(img);
    expect(frame.hasAttribute('data-frozen')).toBe(true);
    expect(img.hidden).toBe(false);
    expect(frame.style.width).toBe('80px');
    expect(img.classList.contains('chat-gif-img-fill')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Play GIF' }));
    expect(frame.hasAttribute('data-frozen')).toBe(true);
    expect(img.getAttribute('src')).toContain('/party.gif');
    fireEvent.load(img);
    expect(frame.hasAttribute('data-frozen')).toBe(false);
  });
});
