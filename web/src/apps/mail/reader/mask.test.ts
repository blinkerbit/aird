// The reading mask's shades around the band that follows the pointer.
import { describe, expect, it } from 'vitest';
import { BAND, shades } from './mask';

describe('reading mask', () => {
  it('centres the band on the pointer', () => {
    expect(shades(300, 800)).toEqual({ top: 300 - BAND / 2, bottom: 300 + BAND / 2 });
  });

  it('keeps the band inside the reader', () => {
    expect(shades(10, 800)).toEqual({ top: 0, bottom: BAND });
    expect(shades(795, 800)?.bottom).toBe(800);
  });

  it('shades nothing while the pointer is outside the reader', () => {
    expect(shades(-5, 800)).toBeNull();
    expect(shades(900, 800)).toBeNull();
  });
});
