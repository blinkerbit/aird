import { describe, expect, it } from 'vitest';
import { rowPress, rowSwiper, type GridRowItem, type GridSwipes } from './MailGrid';

const ROW: GridRowItem = { kind: 'row', key: 'a1\ne1', account: 'a1', id: 'e1', slot: 0, index: 0, expandable: false, expanded: false };
const touch = (x: number) => ({ pointerType: 'touch', button: 0, clientX: x, clientY: 0, pointerId: 1, currentTarget: null }) as unknown as PointerEvent;

describe('rowPress', () => {
  it('opens on a plain click or tap, and ticks only with Shift or Ctrl', () => {
    expect(rowPress({})).toBe('open');
    expect(rowPress({ shiftKey: true })).toBe('tick');
    expect(rowPress({ ctrlKey: true })).toBe('tick');
    expect(rowPress({ metaKey: true })).toBe('tick');
  });
});

describe('rowSwiper', () => {
  it('uses the swipe settings of now, not those of when the row first showed', () => {
    const done: string[] = [];
    const swipes: { current: GridSwipes | undefined } = { current: { start: null, end: null } };
    const swiper = rowSwiper(swipes, () => 100, () => undefined, () => ROW);
    const swipe = (to: number) => {
      swiper.down(touch(0));
      swiper.move(touch(to));
      swiper.up();
    };
    // Nothing chosen: a swipe does nothing.
    swipe(60);
    expect(done).toEqual([]);
    // Chosen while the row is on screen: the next swipe does it.
    swipes.current = { start: { label: 'Archive', icon: 'archive', run: (row) => done.push(`archive ${row.id}`) }, end: null };
    swipe(60);
    swipe(-60);
    expect(done).toEqual(['archive e1']);
    // Changed again: the new choice, on the other side too.
    swipes.current = { start: { label: 'Star', icon: 'star', run: (row) => done.push(`star ${row.id}`) }, end: { label: 'Delete', icon: 'trash', run: (row) => done.push(`delete ${row.id}`) } };
    swipe(60);
    swipe(-60);
    // Not far enough: nothing.
    swipe(20);
    expect(done).toEqual(['archive e1', 'star e1', 'delete e1']);
  });
});
