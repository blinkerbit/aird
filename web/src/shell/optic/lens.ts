// The optics of the Optic themes, without the page: a flat glass slab with a
// curved rim, traced with Snell's law. Numbers in, pixels out.
//
// A slab bends light only in its rim, and the rim is the same all along an edge.
// So one small picture per corner and one thin strip per edge describe a slab of
// any size: a new size costs a few attributes, never a new picture.

export const IOR = 1.52;

/** How a slab is cut: how wide its curved rim is, how thick it is, and how far
    it stands off what is behind it, all in CSS pixels. */
export interface Cut {
  readonly bevel: number;
  readonly thick: number;
  readonly lift: number;
}

/** Corner radii, clockwise from the top left (as CSS orders them). */
export type Radii = readonly [number, number, number, number];

/** Pieces of the picture: four edges, then four corners, clockwise. */
export type Part = 'top' | 'right' | 'bottom' | 'left' | 'tl' | 'tr' | 'br' | 'bl';

export interface Slice {
  readonly part: Part;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** The corner's own radius, and the wider arc its frost follows; 0 on an edge. */
  readonly radius: number;
  readonly arc: number;
}

/** The squircle rim: height and slope at `depth` pixels in from the edge. */
export function profile(depth: number, { bevel, thick }: Cut): [number, number] {
  if (depth >= bevel) return [thick, 0];
  const u = 1 - Math.max(depth, 0.6) / bevel;
  const k = 1 - u ** 4;
  return [thick * k ** 0.25, (thick / bevel) * u ** 3 * k ** -0.75];
}

/** Snell's law: how far a ray that entered straight down has moved sideways
    after falling `drop` pixels under a surface of this slope. */
export function shift(slope: number, drop: number, ior = IOR): number {
  const into = Math.atan(slope);
  return drop * Math.tan(into - Math.asin(Math.sin(into) / ior));
}

/** How far the rim moves what is seen through it, `depth` pixels in. */
export function bend(depth: number, cut: Cut): number {
  const [height, slope] = profile(depth, cut);
  return slope === 0 ? 0 : shift(slope, height + cut.lift);
}

/** The farthest it moves anything: at the very edge. */
export function reach(cut: Cut): number {
  return bend(0, cut);
}

/** A cut that fits: a rim no wider than `most` of the shorter side, and in step with it as deep. */
export function fit(w: number, h: number, cut: Cut, most = 0.5): Cut {
  const bevel = Math.min(cut.bevel, Math.min(w, h) * most);
  return { bevel, thick: Math.min(cut.thick, bevel * 1.5), lift: cut.lift };
}

/** The frost of a float turns more gently in a corner than the glass does, or
    its clear rim would read as a picture frame: an arc this many bevels wider. */
const FROST_ARC = 1.3;
/** It is full this share of the bevel in: before the words and signs of a menu begin. */
const FROST_FULL = 0.72;

/** Where each piece goes. An edge between two square corners lies flush against
    something (a sheet at the bottom of a phone), so it has no rim. */
export function slices(w: number, h: number, radii: Radii, bevel: number, frosted = false): Slice[] {
  const half = Math.min(w, h) / 2;
  const [tl, tr, br, bl] = radii.map((r) => Math.min(Math.max(r, 0), half)) as [number, number, number, number];
  const top = tl > 0 || tr > 0;
  const right = tr > 0 || br > 0;
  const bottom = br > 0 || bl > 0;
  const left = bl > 0 || tl > 0;
  // A square corner needs a picture only where two rims meet in it.
  const arc = (r: number, one: boolean, other: boolean) => {
    if (r === 0 && !(one && other)) return 0;
    return Math.min(half, Math.max(r, bevel, frosted ? r + bevel * FROST_ARC : 0));
  };
  const arcs = { tl: arc(tl, top, left), tr: arc(tr, top, right), br: arc(br, bottom, right), bl: arc(bl, bottom, left) };
  const size = { tl: Math.ceil(arcs.tl), tr: Math.ceil(arcs.tr), br: Math.ceil(arcs.br), bl: Math.ceil(arcs.bl) };
  const deep = Math.ceil(bevel);
  const out: Slice[] = [];
  const add = (part: Part, x: number, y: number, wide: number, high: number, radius = 0, turn = 0) => {
    if (wide > 0 && high > 0) out.push({ part, x, y, w: wide, h: high, radius, arc: turn });
  };
  // Edges reach a pixel under the corners drawn over them, so no seam shows at a fractional zoom.
  const under = (end: number) => (end > 0 ? end - 1 : 0);
  if (top) add('top', under(size.tl), 0, w - under(size.tl) - under(size.tr), deep);
  if (right) add('right', w - deep, under(size.tr), deep, h - under(size.tr) - under(size.br));
  if (bottom) add('bottom', under(size.bl), h - deep, w - under(size.bl) - under(size.br), deep);
  if (left) add('left', 0, under(size.tl), deep, h - under(size.tl) - under(size.bl));
  add('tl', 0, 0, size.tl, size.tl, tl, arcs.tl);
  add('tr', w - size.tr, 0, size.tr, size.tr, tr, arcs.tr);
  add('br', w - size.br, h - size.br, size.br, size.br, br, arcs.br);
  add('bl', 0, h - size.bl, size.bl, size.bl, bl, arcs.bl);
  return out;
}

/** Distance into a corner at the top left and the way out from there: [depth, x, y]. */
export function inCorner(x: number, y: number, radius: number): [number, number, number] {
  const dx = radius - x;
  const dy = radius - y;
  if (dx > 0 && dy > 0) {
    const length = Math.hypot(dx, dy);
    return [radius - length, -dx / length, -dy / length];
  }
  return x < y ? [x, -1, 0] : [y, 0, -1];
}

/** Each piece is worked out as if it lay at the top or the left, then mirrored
    into place: 1 as it is, -1 turned, across and down. */
const FLIP: Record<Part, readonly [number, number]> = {
  top: [1, 1],
  right: [-1, 1],
  bottom: [1, -1],
  left: [1, 1],
  tl: [1, 1],
  tr: [-1, 1],
  br: [-1, -1],
  bl: [1, -1],
};

/** Depth and the way out at a point of a piece, before it is mirrored. */
function inPiece(part: Part, x: number, y: number, radius: number): [number, number, number] {
  if (part === 'left' || part === 'right') return [x, -1, 0];
  if (part === 'top' || part === 'bottom') return [y, 0, -1];
  return inCorner(x, y, radius);
}

/** Comes in smoothly from the very edge and is full `bevel` pixels in: frost, and stress. */
function frost(depth: number, bevel: number): number {
  const t = Math.min(1, Math.max(0, depth / bevel));
  return t * t * (3 - 2 * t);
}

/** One piece as a picture. Red and green say where a pixel looks for what is
    behind the glass (128 = straight on), as an SVG displacement map of scale
    `2 * reach(cut)`; blue is how frosted it is: clear in the rim, 255 inside. */
export function picture({ part, radius, arc }: Pick<Slice, 'part' | 'radius' | 'arc'>, cut: Cut): { data: Uint8ClampedArray; w: number; h: number } {
  const size = Math.ceil(part.length > 2 ? cut.bevel : arc);
  const w = part === 'top' || part === 'bottom' ? 1 : size;
  const h = part === 'left' || part === 'right' ? 1 : size;
  const [flipX, flipY] = FLIP[part];
  const most = reach(cut);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const col = i % w;
    const row = (i - col) / w;
    const x = (flipX < 0 ? w - 1 - col : col) + 0.5;
    const y = (flipY < 0 ? h - 1 - row : row) + 0.5;
    const [depth, outX, outY] = inPiece(part, x, y, radius);
    // Round a corner it goes on past the glass: the browser blends neighbouring pixels.
    const share = (bend(depth, cut) / most) * 127;
    const middle = frost(inPiece(part, x, y, arc)[0], cut.bevel * FROST_FULL);
    data.set([128 - outX * share * flipX, 128 - outY * share * flipY, 255 * middle, 255], i * 4);
  }
  return { data, w, h };
}

/** Photoelasticity: stressed glass between polarisers shows coloured fringes.
    How hard each pixel of a block is stressed by a press at (px, py): most under
    the finger, in four lobes, hardly at all some 100 pixels away, and nothing at
    the free edge. Every length is in screen pixels, `scale` of them to a CSS pixel. */
export function stressField(w: number, h: number, radius: number, px: number, py: number, scale = 1): Float32Array {
  const field = new Float32Array(w * h);
  const r = Math.min(radius, w / 2, h / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [depth] = inCorner(Math.min(x, w - 1 - x) + 0.5, Math.min(y, h - 1 - y) + 0.5, r);
      const dx = x + 0.5 - px;
      const dy = y + 0.5 - py;
      const far = Math.hypot(dx, dy) || 1;
      const away = far / scale;
      // |sin 2a| without the angle.
      const lobes = 0.55 + 0.9 * Math.abs((dx * dy) / (far * far));
      field[y * w + x] = (52 / (away + 18)) * Math.exp(-((away / 70) ** 2)) * lobes * frost(depth, 7 * scale);
    }
  }
  return field;
}

/** The fringes for every force from 0 up in steps of 1/64, three bytes a step:
    each colour of light fades and returns at its own pace. What the three have in
    common is grey, which only muddies the glass, so little of it is kept. */
const FRINGE_STEPS = 64;
const FRINGE_MOST = 4 * FRINGE_STEPS;
const FRINGE_STRENGTH = 0.75;
const FRINGE_GREY = 0.18;
let fringes: Uint8Array | null = null;
function fringeTable(): Uint8Array {
  if (fringes) return fringes;
  const waves = [630, 532, 465];
  const table = new Uint8Array(FRINGE_MOST * 3);
  for (let step = 0; step < FRINGE_MOST; step++) {
    const lights = waves.map((wave) => Math.sin((Math.PI * step * 620) / (FRINGE_STEPS * wave)) ** 2);
    const grey = Math.min(...lights) * (1 - FRINGE_GREY);
    lights.forEach((light, c) => {
      table[step * 3 + c] = Math.round(255 * FRINGE_STRENGTH * (light - grey));
    });
  }
  fringes = table;
  return table;
}

/** Paints the fringes of a stress field into `data`, pressed as hard as `load` (0 to 1).
    As between real polarisers there are two ways to see them: `bright` takes light
    away (white where nothing is stressed, to multiply with what is below), the
    other way adds light (black there, to screen over it). */
export function paintStress(field: Float32Array, load: number, bright: boolean, data: Uint8ClampedArray): void {
  const table = fringeTable();
  for (let at = 0; at < field.length; at++) {
    const step = Math.min(FRINGE_MOST - 1, Math.round((field[at] ?? 0) * load * FRINGE_STEPS)) * 3;
    for (let c = 0; c < 3; c++) {
      const light = table[step + c] ?? 0;
      data[at * 4 + c] = bright ? 255 - light : light;
    }
    data[at * 4 + 3] = 255;
  }
}
