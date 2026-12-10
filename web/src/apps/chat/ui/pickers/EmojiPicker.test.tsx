import { fireEvent, render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRaw, writeRaw } from '@lib/storage';
import { RECENT_KEY } from './emoji';
import { EmojiPicker } from './EmojiPicker';

// The real catalog (aird/static/js/emoji-catalog.js) loads through the lazy import.

function setup() {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<EmojiPicker onPick={onPick} onClose={onClose} />);
  return { onPick, onClose };
}

const search = () => screen.getByRole('searchbox', { name: 'Search emoji' });

afterEach(() => {
  writeRaw(RECENT_KEY, null);
});

describe('EmojiPicker', () => {
  it('starts on Smileys without recents, picks on click and remembers the pick', async () => {
    const { onPick } = setup();
    const grin = await screen.findByRole('button', { name: 'grinning face' });
    expect(screen.getByRole('tab', { name: 'Smileys & emotion' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(grin);
    expect(onPick).toHaveBeenCalledWith('😀');
    expect(readRaw(RECENT_KEY)).toBe(JSON.stringify(['😀']));
  });

  it('starts on Recent when there are recents, naming tone variants after their base', async () => {
    writeRaw(RECENT_KEY, JSON.stringify(['👋🏽', '😀']));
    setup();
    expect(await screen.findByRole('button', { name: 'waving hand' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Recently used' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('grid', { name: 'Recently used' })).toBeTruthy();
  });

  it('searches by name, picks the first result with Enter, and says when nothing matches', async () => {
    const { onPick } = setup();
    await screen.findByRole('button', { name: 'grinning face' });
    fireEvent.input(search(), { target: { value: 'unicorn' } });
    expect(screen.getByRole('button', { name: 'unicorn' })).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith('🦄');
    fireEvent.input(search(), { target: { value: 'zzzqqq' } });
    expect(screen.getByText('No emoji match “zzzqqq”')).toBeTruthy();
  });

  it('moves with the arrow keys, goes up to the tabs, and closes with Escape', async () => {
    const { onClose } = setup();
    const first = await screen.findByRole('button', { name: 'grinning face' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = document.activeElement as HTMLElement;
    expect(second.getAttribute('aria-label')).toBe('grinning face with big eyes');
    expect(second.tabIndex).toBe(0);
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect((document.activeElement as HTMLElement).dataset.index).toBe('9');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Smileys & emotion' }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('changes category with the arrow keys on the tabs', async () => {
    setup();
    await screen.findByRole('button', { name: 'grinning face' });
    const smileys = screen.getByRole('tab', { name: 'Smileys & emotion' });
    smileys.focus();
    fireEvent.keyDown(smileys, { key: 'ArrowRight' });
    const people = screen.getByRole('tab', { name: 'People & body' });
    expect(people.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(people);
    expect(screen.getByRole('button', { name: 'waving hand' })).toBeTruthy();
    fireEvent.keyDown(people, { key: 'ArrowDown' });
    expect((document.activeElement as HTMLElement).dataset.index).toBe('0');
  });

  it('opens skin tones with Shift+Enter or right-click, and picks one', async () => {
    const { onPick } = setup();
    await screen.findByRole('button', { name: 'grinning face' });
    fireEvent.click(screen.getByRole('tab', { name: 'People & body' }));
    const wave = screen.getByRole('button', { name: 'waving hand' });
    expect(wave.getAttribute('aria-keyshortcuts')).toBe('Shift+Enter');
    wave.focus();
    fireEvent.keyDown(wave, { key: 'Enter', shiftKey: true });
    const tones = screen.getByRole('group', { name: 'Skin tones for waving hand' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'waving hand, default skin tone' }));
    fireEvent.keyDown(tones, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Skin tones for waving hand' })).toBeNull();
    expect(document.activeElement).toBe(wave);
    fireEvent.contextMenu(wave);
    fireEvent.click(screen.getByRole('button', { name: 'waving hand, medium skin tone' }));
    expect(onPick).toHaveBeenCalledWith('👋🏽');
    expect(screen.queryByRole('group', { name: 'Skin tones for waving hand' })).toBeNull();
  });

  it('sends typing from the grid to the search box', async () => {
    setup();
    const first = await screen.findByRole('button', { name: 'grinning face' });
    first.focus();
    fireEvent.keyDown(first, { key: 'c' });
    expect(document.activeElement).toBe(search());
    expect((search() as HTMLInputElement).value).toBe('c');
  });
});
