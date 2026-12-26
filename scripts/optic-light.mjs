// Makes aird/static/img/optic-light.webp, the pattern on the wall of the Optic
// themes: light that has gone through a wavy pane, traced ray by ray. Run it only
// to change the pattern (another `seed`, a longer `fall`); the picture is committed.
//   node scripts/optic-light.mjs [file]
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const W = 1200;
const H = 750;
/** Rays per pixel, across and down. */
const RAYS = 3;
/** The pane: how many waves, how many of them fit the picture's width, which way they run
    and how far they stray from it. Then how far behind the pane the wall is, counted in
    focal lengths; how strongly bright folds show; and how big the lamp is, in pixels. */
const PANE = { seed: 61, waves: 22, low: 0.8, high: 5, angle: -0.85, spread: 1, fall: 1.8, gain: 0.5, lamp: 1.3 };

/** The same numbers for the same seed, so the same picture. */
function numbers(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** The pane's surface. Every wave fits the picture a whole number of times, so its edges meet. */
function surface({ seed, waves, low, high, angle, spread }) {
  const next = numbers(seed);
  const list = [];
  while (list.length < waves) {
    const cycles = low + (high - low) * next();
    const turn = angle + (next() - 0.5) * spread;
    const across = Math.round(cycles * Math.cos(turn));
    const down = Math.round((cycles * Math.sin(turn) * H) / W);
    const phase = next() * 2 * Math.PI;
    if (across === 0 && down === 0) continue;
    const kx = (2 * Math.PI * across) / W;
    const ky = (2 * Math.PI * down) / H;
    list.push({ kx, ky, height: 1 / (kx * kx + ky * ky), phase });
  }
  return list;
}

/** Sends an even sheet of rays through the pane and counts where they land. */
function trace(list, fall) {
  const wall = new Float32Array(W * H);
  const land = (x, y) => {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const x1 = (x0 + 1) % W;
    const y1 = (y0 + 1) % H;
    wall[y0 * W + x0] += (1 - fx) * (1 - fy);
    wall[y0 * W + x1] += fx * (1 - fy);
    wall[y1 * W + x0] += (1 - fx) * fy;
    wall[y1 * W + x1] += fx * fy;
  };
  const wrap = (v, size) => ((v % size) + size) % size;
  const far = fall / Math.sqrt(list.length / 2);
  for (let j = 0; j < H * RAYS; j++) {
    for (let i = 0; i < W * RAYS; i++) {
      const x = (i + 0.5) / RAYS;
      const y = (j + 0.5) / RAYS;
      let slopeX = 0;
      let slopeY = 0;
      for (const { kx, ky, height, phase } of list) {
        const slope = height * Math.cos(kx * x + ky * y + phase);
        slopeX += kx * slope;
        slopeY += ky * slope;
      }
      land(wrap(x + far * slopeX - 0.5, W), wrap(y + far * slopeY - 0.5, H));
    }
  }
  return wall;
}

/** A lamp is never a point: its size softens every edge a little. */
function soften(wall, lamp) {
  const reach = Math.ceil(lamp * 3);
  const weights = Array.from({ length: 2 * reach + 1 }, (_, k) => Math.exp(-((k - reach) ** 2) / (2 * lamp * lamp)));
  const pass = (from, step) => {
    const to = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) to[y * W + x] = weights.reduce((sum, weight, k) => sum + weight * from[step(x, y, k - reach)], 0);
    return to;
  };
  const across = pass(wall, (x, y, k) => y * W + ((x + k + W) % W));
  return pass(across, (x, y, k) => ((y + k + H) % H) * W + x);
}

/** Even light is mid grey, so the picture only adds light to the colours under it, or takes it. */
function develop(wall, gain) {
  const mean = wall.reduce((sum, v) => sum + v, 0) / wall.length;
  return Uint8Array.from(wall, (v) => {
    const more = v / mean - 1;
    return Math.round(more > 0 ? 128 + 127 * (1 - Math.exp(-more * gain)) : 128 + 96 * more);
  });
}

const grey = develop(soften(trace(surface(PANE), PANE.fall), PANE.lamp), PANE.gain);
const file = process.argv[2] ?? fileURLToPath(new URL('../aird/static/img/optic-light.webp', import.meta.url));
// Chromium is here for the tests, and writes WebP.
const browser = await chromium.launch();
const page = await browser.newPage();
const webp = await page.evaluate(
  ([text, w, h]) => {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const context = canvas.getContext('2d');
    const image = context.createImageData(w, h);
    for (const [i, v] of bytes.entries()) image.data.set([v, v, v, 255], i * 4);
    context.putImageData(image, 0, 0);
    return canvas.toDataURL('image/webp', 0.62).split(',')[1];
  },
  [Buffer.from(grey).toString('base64'), W, H],
);
await browser.close();
const data = Buffer.from(webp, 'base64');
writeFileSync(file, data);
console.log(`${file}: ${(data.length / 1024).toFixed(1)} KB`);
