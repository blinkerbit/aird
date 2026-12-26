import { describe, expect, it } from 'vitest';
import { bend, fit, inCorner, paintStress, picture, profile, reach, shift, slices, stressField } from './lens';
import type { Cut, Part, Slice } from './lens';

const CUT: Cut = { bevel: 16, thick: 24, lift: 18 };

/** The picture of a slab put together from its pieces, the way the filter does: each over the ones before. */
function whole(w: number, h: number, parts: readonly Slice[], cut: Cut): (x: number, y: number) => [number, number, number] {
  const pictures = parts.map((slice) => ({ slice, ...picture(slice, cut) }));
  return (x, y) => {
    let at: [number, number, number] = [128, 128, 255];
    for (const { slice, data, w: wide, h: high } of pictures) {
      if (x < slice.x || y < slice.y || x >= slice.x + slice.w || y >= slice.y + slice.h) continue;
      const col = Math.min(wide - 1, Math.floor(((x - slice.x) / slice.w) * wide));
      const row = Math.min(high - 1, Math.floor(((y - slice.y) / slice.h) * high));
      const i = (row * wide + col) * 4;
      at = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
    }
    return at;
  };
}

describe('the rim', () => {
  it('is steep at the edge and flat inside', () => {
    expect(profile(0.6, CUT)[1]).toBeGreaterThan(2);
    expect(profile(16, CUT)).toEqual([24, 0]);
    expect(profile(3, CUT)[0]).toBeLessThan(24);
  });

  it('bends light the way Snell says', () => {
    expect(shift(0, 30)).toBe(0);
    // 45 degrees in, asin(sin 45 / 1.52) = 27.7 inside: off by 17.3 degrees from straight down.
    expect(shift(1, 30)).toBeCloseTo(30 * Math.tan(((45 - 27.7) * Math.PI) / 180), 1);
    expect(bend(16, CUT)).toBe(0);
    expect(reach(CUT)).toBeGreaterThan(bend(4, CUT));
  });

  it('shrinks to fit a small block', () => {
    expect(fit(120, 20, CUT)).toEqual({ bevel: 10, thick: 15, lift: 18 });
    expect(fit(500, 300, CUT)).toEqual(CUT);
    // A toast: words from its icon on lie on the frost.
    expect(fit(400, 42, CUT, 1 / 6)).toEqual({ bevel: 7, thick: 10.5, lift: 18 });
    expect(fit(400, 300, CUT, 1 / 6)).toEqual(CUT);
  });

  it('knows how deep a point lies in a corner, and which way is out', () => {
    expect(inCorner(0, 0, 10)[0]).toBeLessThan(0);
    const [depth, x, y] = inCorner(5, 5, 10);
    expect(depth).toBeCloseTo(10 - Math.hypot(5, 5));
    expect(x).toBeCloseTo(-Math.SQRT1_2);
    expect(y).toBeCloseTo(-Math.SQRT1_2);
    expect(inCorner(3, 20, 10)).toEqual([3, -1, 0]);
  });
});

describe('the pieces', () => {
  const names = (parts: readonly Slice[]): Part[] => parts.map((slice) => slice.part);

  it('cover a rounded slab: four edges, then four corners over them', () => {
    expect(names(slices(300, 200, [22, 22, 22, 22], 16))).toEqual(['top', 'right', 'bottom', 'left', 'tl', 'tr', 'br', 'bl']);
  });

  it('leave a flush edge without a rim', () => {
    // A phone's bottom sheet: round above, square below.
    const sheet = slices(390, 500, [22, 22, 0, 0], 16);
    expect(names(sheet)).toEqual(['top', 'right', 'left', 'tl', 'tr']);
    const left = sheet.find((slice) => slice.part === 'left');
    expect((left?.y ?? 0) + (left?.h ?? 0)).toBe(500);
    expect(slices(390, 40, [0, 0, 0, 0], 16)).toEqual([]);
  });

  it('never reach past the slab, however small it is', () => {
    for (const [w, h, r] of [[36, 36, 18], [97.5, 32, 14], [40, 24, 99], [17, 200, 8]] as const) {
      const cut = fit(w, h, CUT);
      for (const frosted of [false, true]) {
        for (const slice of slices(w, h, [r, r, r, r], cut.bevel, frosted)) {
          expect(slice.x).toBeGreaterThanOrEqual(-1);
          expect(slice.y).toBeGreaterThanOrEqual(-1);
          expect(slice.x + slice.w).toBeLessThanOrEqual(w + 1);
          expect(slice.y + slice.h).toBeLessThanOrEqual(h + 1);
        }
      }
    }
  });

  it('look inwards from every side, straight on in the middle', () => {
    const at = whole(200, 120, slices(200, 120, [22, 22, 22, 22], CUT.bevel, true), CUT);
    expect(at(100, 60)).toEqual([128, 128, 255]);
    expect(at(1, 60)[0]).toBeGreaterThan(200);
    expect(at(198, 60)[0]).toBeLessThan(56);
    expect(at(100, 1)[1]).toBeGreaterThan(200);
    expect(at(100, 118)[1]).toBeLessThan(56);
    expect(at(1, 60)[1]).toBe(128);
  });

  it('go on past a round corner, so the edge stays smooth', () => {
    const at = whole(200, 120, slices(200, 120, [22, 22, 22, 22], CUT.bevel, true), CUT);
    expect(at(4, 4)[0]).toBeGreaterThan(200);
    expect(at(4, 4)[1]).toBeGreaterThan(200);
  });

  it('meet without a step', () => {
    const at = whole(200, 120, slices(200, 120, [22, 22, 22, 22], CUT.bevel, true), CUT);
    const corner = Math.ceil(22 + CUT.bevel * 1.3);
    for (const depth of [1, 5, 9, 14]) {
      const [before, after] = [at(corner - 1.5, depth), at(corner + 1.5, depth)];
      for (const c of [0, 1, 2] as const) expect(Math.abs(before[c] - after[c])).toBeLessThanOrEqual(2);
    }
  });

  it('are clear at the edge and frosted where text is', () => {
    const at = whole(200, 120, slices(200, 120, [22, 22, 22, 22], CUT.bevel, true), CUT);
    expect(at(1, 60)[2]).toBeLessThan(20);
    expect(at(6, 60)[2]).toBeLessThan(200);
    expect(at(13, 60)[2]).toBe(255);
  });
});

describe('the press pattern', () => {
  it('is strongest at the finger and nothing at the edge', () => {
    const field = stressField(80, 40, 16, 30, 20);
    expect(field[0]).toBe(0);
    expect(field[20 * 80]).toBeLessThan(0.05);
    expect(field[20 * 80 + 31]).toBeGreaterThan(field[20 * 80 + 50] ?? 0);
  });

  it('stays near the finger on a wide button', () => {
    const field = stressField(400, 40, 16, 30, 20);
    expect(field[20 * 400 + 60]).toBeGreaterThan(0.3);
    expect(field[20 * 400 + 230]).toBeLessThan(0.01);
  });

  it('looks the same on a dense screen', () => {
    const plain = stressField(80, 40, 16, 30, 20);
    const dense = stressField(160, 80, 32, 60, 40, 2);
    expect(dense[40 * 160 + 100]).toBeCloseTo(plain[20 * 80 + 50] ?? 0, 1);
  });

  it('is coloured, and gone where nothing is stressed or nobody presses', () => {
    const field = stressField(80, 40, 16, 30, 20);
    for (const bright of [true, false]) {
      const nothing = bright ? 255 : 0;
      const data = new Uint8ClampedArray(80 * 40 * 4);
      paintStress(field, 1, bright, data);
      expect([...data.slice(0, 4)]).toEqual([nothing, nothing, nothing, 255]);
      const reds = new Set<number>();
      let most = 0;
      for (let i = 0; i < data.length; i += 4) {
        reds.add(data[i] ?? 0);
        most = Math.max(most, Math.abs((data[i] ?? 0) - nothing));
      }
      expect(reds.size).toBeGreaterThan(20);
      // Never the full strength, so the label can be read.
      expect(most).toBeLessThan(200);
      paintStress(field, 0, bright, data);
      expect(data.every((v, i) => v === (i % 4 === 3 ? 255 : nothing))).toBe(true);
    }
  });
});
