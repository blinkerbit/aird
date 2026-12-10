import { fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatApi } from '../../data/api';
import type { KlipyItem } from '../../data/types';
import { GifPicker } from './GifPicker';

const gif = (id: string, title: string, host = 'static.klipy.com'): KlipyItem => ({
  id,
  title,
  url: `https://${host}/${id}.gif`,
  preview: `https://${host}/${id}-sm.gif`,
  width: 220,
  height: 124,
});

const TRENDING = [gif('dance', 'Happy dance'), gif('thumbs', 'Thumbs up'), gif('bad', 'Bad host', 'evil.example')];

function serve(pages: Record<string, { results: KlipyItem[]; next: number | null }>) {
  return vi.spyOn(chatApi, 'klipy').mockImplementation((q: string, offset: number) => {
    const page = pages[`${q}@${offset}`];
    return page ? Promise.resolve(page) : Promise.reject(Object.assign(new Error('Unexpected'), { status: 400 }));
  });
}

function setup(props: { onUpload?: () => void } = {}) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<GifPicker onPick={onPick} onClose={onClose} {...props} />);
  return { onPick, onClose };
}

afterEach(() => vi.restoreAllMocks());

describe('GifPicker', () => {
  it('shows trending GIFs from KLIPY hosts only, sized, lazy, with the KLIPY credit', async () => {
    const klipy = serve({ '@0': { results: TRENDING, next: null } });
    setup();
    const dance = await screen.findByRole('button', { name: 'Happy dance' });
    expect(klipy).toHaveBeenCalledWith('', 0, expect.any(AbortSignal));
    expect(screen.queryByRole('button', { name: 'Bad host' })).toBeNull();
    const img = dance.querySelector('img');
    expect(img?.getAttribute('src')).toBe('https://static.klipy.com/dance-sm.gif');
    expect(img?.getAttribute('loading')).toBe('lazy');
    expect(img?.getAttribute('width')).toBe('220');
    expect(screen.getByRole('grid', { name: 'Trending GIFs' })).toBeTruthy();
    const credit = screen.getByRole('link', { name: /Powered by KLIPY/ });
    expect(credit.getAttribute('href')).toBe('https://klipy.com/');
    expect(credit.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('picks a GIF on click', async () => {
    serve({ '@0': { results: TRENDING, next: null } });
    const { onPick } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Thumbs up' }));
    expect(onPick).toHaveBeenCalledWith(TRENDING[1]);
  });

  it('searches after a pause in typing, and says when nothing matches', async () => {
    const klipy = serve({ '@0': { results: TRENDING, next: null }, 'cats@0': { results: [gif('cat', 'Cat')], next: null }, 'zzz@0': { results: [], next: null } });
    setup();
    await screen.findByRole('button', { name: 'Happy dance' });
    const search = screen.getByRole('searchbox', { name: 'Search GIFs' });
    fireEvent.input(search, { target: { value: 'cats' } });
    expect(await screen.findByRole('button', { name: 'Cat' })).toBeTruthy();
    expect(klipy).toHaveBeenCalledWith('cats', 0, expect.any(AbortSignal));
    expect(screen.getByRole('grid', { name: 'GIFs for “cats”' })).toBeTruthy();
    fireEvent.input(search, { target: { value: 'zzz' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(await screen.findByText('No GIFs for “zzz”')).toBeTruthy();
  });

  it('loads more on request, then stops offering more', async () => {
    const klipy = serve({
      '@0': { results: TRENDING, next: 3 },
      '@3': { results: [gif('wave', 'Wave'), gif('dance', 'Happy dance')], next: null },
    });
    setup();
    await screen.findByRole('button', { name: 'Happy dance' });
    fireEvent.click(screen.getByRole('button', { name: 'More GIFs' }));
    expect(await screen.findByRole('button', { name: 'Wave' })).toBeTruthy();
    expect(klipy).toHaveBeenCalledWith('', 3, expect.any(AbortSignal));
    expect(screen.getAllByRole('button', { name: 'Happy dance' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'More GIFs' })).toBeNull();
  });

  it('says when GIF search is not set up (503)', async () => {
    vi.spyOn(chatApi, 'klipy').mockRejectedValue(Object.assign(new Error('KLIPY is not configured'), { status: 503 }));
    setup();
    expect(await screen.findByText("GIF search isn't set up on this server")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it("shows the server's error with a retry", async () => {
    const klipy = vi
      .spyOn(chatApi, 'klipy')
      .mockRejectedValueOnce(Object.assign(new Error('KLIPY rate limit'), { status: 429 }))
      .mockResolvedValue({ results: TRENDING, next: null });
    setup();
    expect(await screen.findByText('KLIPY rate limit')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Happy dance' })).toBeTruthy();
    expect(klipy).toHaveBeenCalledTimes(2);
  });

  it('shows an empty state when there is nothing', async () => {
    serve({ '@0': { results: [], next: null } });
    setup();
    expect(await screen.findByText('No GIFs')).toBeTruthy();
  });

  it('moves with the keyboard, closes with Escape, and offers upload and pause', async () => {
    serve({ '@0': { results: TRENDING, next: null } });
    const onUpload = vi.fn();
    const { onClose } = setup({ onUpload });
    await screen.findByRole('button', { name: 'Happy dance' });
    const search = screen.getByRole('searchbox', { name: 'Search GIFs' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Happy dance' }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Thumbs up' }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(search);
    // Tests run with reduced motion: GIFs start paused.
    const pause = screen.getByRole('button', { name: 'Pause GIFs' });
    expect(pause.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pause);
    expect(pause.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Upload a GIF' }));
    expect(onUpload).toHaveBeenCalledOnce();
    fireEvent.keyDown(search, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});
