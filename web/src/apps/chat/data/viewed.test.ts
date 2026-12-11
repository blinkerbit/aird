// Every chat tile on screen is being read while the window is visible and focused.
import { afterEach, describe, expect, it, vi } from 'vitest';

const onScreen = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('@shell', async (original) => ({ ...(await original<Record<string, unknown>>()), conversationsOnScreen: () => onScreen.ids }));

const { activeId, viewedIds } = await import('./store');

afterEach(() => {
  onScreen.ids = [];
  activeId.value = '';
  vi.restoreAllMocks();
});

describe('viewedIds', () => {
  it('counts a background chat tile as read while the window is visible and focused', () => {
    activeId.value = 'one';
    onScreen.ids = ['one', 'two'];
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    expect(viewedIds()).toEqual(['one', 'two']);
  });

  it('leaves background tiles unread while the window is in the background or hidden', () => {
    activeId.value = 'one';
    onScreen.ids = ['one', 'two'];
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    expect(viewedIds()).toEqual(['one']);
    focus.mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    expect(viewedIds()).toEqual(['one']);
  });
});
