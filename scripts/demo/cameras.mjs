// Fake webcams for the demo call: drawn people who breathe, nod and blink, one
// clip each, in the raw format Chromium's --use-file-for-fake-video-capture reads.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SIZE = { width: 960, height: 540 };
const FPS = 12;
const SECONDS = 4;

const LOOKS = {
  ana: { wall: ['#ffd9a8', '#f08a6c'], skin: '#d99a6c', hair: '#3a2318', top: '#2f6f73', long: true },
  ben: { wall: ['#a9d6f5', '#4c7fc4'], skin: '#8d5a3b', hair: '#1c1512', top: '#e8b04a', long: false },
  cleo: { wall: ['#c9e4c5', '#5d9b84'], skin: '#f0c49c', hair: '#15151c', top: '#8a5bbd', long: true },
};

/** One frame at `t` (0 to 1). Every movement is a whole number of cycles, so the clip loops cleanly. */
function frame(look, t) {
  const wave = (cycles, shift = 0) => Math.sin((t * cycles + shift) * Math.PI * 2);
  const breath = wave(1) * 3;
  const nod = wave(2) * 4;
  const tilt = wave(1, 0.2) * 2.2;
  const blink = t > 0.46 && t < 0.5 ? 0.12 : 1;
  const mouth = 5 + Math.abs(wave(5)) * 7;
  const back = look.long ? `<path d="M372 214 q-14 190 18 214 h180 q32 -24 18 -214z" fill="${look.hair}"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540" width="960" height="540">
    <defs><linearGradient id="w" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${look.wall[0]}"/><stop offset="1" stop-color="${look.wall[1]}"/></linearGradient></defs>
    <rect width="960" height="540" fill="url(#w)"/>
    <rect x="70" y="60" width="190" height="230" rx="14" fill="#fff" opacity=".35"/>
    <path d="M165 60v230M70 175h190" stroke="#fff" stroke-width="8" opacity=".45"/>
    <rect x="720" y="250" width="180" height="12" rx="6" fill="#fff" opacity=".5"/>
    <rect x="740" y="180" width="22" height="70" fill="#fff" opacity=".55"/><rect x="768" y="192" width="18" height="58" fill="#fff" opacity=".4"/><rect x="792" y="172" width="26" height="78" fill="#fff" opacity=".48"/>
    <g transform="translate(0 ${breath})">
      <g transform="rotate(${tilt} 480 380) translate(0 ${nod})">${back}</g>
      <path d="M250 560 q10 -150 160 -160 h140 q150 10 160 160z" fill="${look.top}"/>
      <rect x="440" y="340" width="80" height="84" rx="36" fill="${look.skin}"/>
      <g transform="rotate(${tilt} 480 380) translate(0 ${nod})">
        <ellipse cx="480" cy="250" rx="98" ry="118" fill="${look.skin}"/>
        <path d="M376 250 q-10 -140 104 -146 q114 6 104 146 q-22 -76 -70 -84 q-90 26 -138 84z" fill="${look.hair}"/>
        <ellipse cx="442" cy="252" rx="9" ry="${11 * blink}" fill="#241a16"/><ellipse cx="518" cy="252" rx="9" ry="${11 * blink}" fill="#241a16"/>
        <path d="M424 226 q18 -10 34 -2M502 224 q18 -8 34 2" stroke="${look.hair}" stroke-width="6" fill="none" stroke-linecap="round"/>
        <ellipse cx="480" cy="314" rx="24" ry="${mouth}" fill="#7c2f2f"/>
      </g>
    </g></svg>`;
}

/** Draw each person's clip into `dir`; returns { ana: path, … }. */
export async function drawCameras(browser, ffmpeg, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const entries = await Promise.all(Object.entries(LOOKS).map(async ([who, look]) => {
    const page = await browser.newPage({ viewport: SIZE });
    const count = FPS * SECONDS;
    for (let i = 0; i < count; i += 1) {
      await page.setContent(`<body style="margin:0">${frame(look, i / count)}</body>`);
      await page.screenshot({ path: path.join(dir, `${who}-${String(i).padStart(3, '0')}.jpg`), type: 'jpeg', quality: 92 });
    }
    await page.close();
    const clip = path.join(dir, `${who}.y4m`);
    execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', path.join(dir, `${who}-%03d.jpg`), '-pix_fmt', 'yuv420p', clip]);
    return [who, clip];
  }));
  return Object.fromEntries(entries);
}
