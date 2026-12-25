/**
 * Record demo.webp and the README's still pictures (docs/media/) in the Glass theme.
 *
 *   npm run demo:record
 *
 * Needs a web build (npm run web:build), Aird's Python packages (.venv, or
 * AIRD_PYTHON) and a livekit-server binary for the call (on PATH, or
 * LIVEKIT_BIN). AIRD_CHROMIUM names a Chromium to use instead of Playwright's.
 * Everything runs on loopback with fake people in a temporary folder.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, FFMPEG, REPO, sleep, startKit } from './demo/kit.mjs';

const GROUP = 'Harbour launch';
const MEDIA = path.join(REPO, 'docs', 'media');
const DEMO = path.join(REPO, 'demo.webp');
const WIDTH = 1100;
const FPS = 10;

/** Headless Chromium draws no pointer, so the page gets one that follows the mouse. */
function drawPointer() {
  addEventListener('DOMContentLoaded', () => {
    const dot = document.createElement('div');
    dot.id = 'demoPointer';
    dot.setAttribute('aria-hidden', 'true');
    Object.assign(dot.style, {
      position: 'fixed', left: '-40px', top: '-40px', width: '22px', height: '22px', margin: '-11px 0 0 -11px',
      borderRadius: '50%', background: 'rgba(255,255,255,.55)', border: '2px solid rgba(20,30,60,.65)',
      zIndex: '2147483647', pointerEvents: 'none', transition: 'transform .12s ease',
    });
    document.documentElement.append(dot);
    addEventListener('mousemove', (e) => { dot.style.left = `${e.clientX}px`; dot.style.top = `${e.clientY}px`; }, true);
    addEventListener('mousedown', () => { dot.style.transform = 'scale(.65)'; }, true);
    addEventListener('mouseup', () => { dot.style.transform = ''; }, true);
  });
}

async function glideAndClick(page, target) {
  const locator = typeof target === 'string' ? page.locator(target).first() : target;
  await locator.waitFor({ timeout: 10_000 });
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await sleep(150);
  await locator.click();
}

/** Save every painted frame with its time, at full quality (recordVideo is too soft for text). */
async function film(page, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const frames = [];
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(dir, `${String(frames.length).padStart(5, '0')}.jpg`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    frames.push({ file, at: metadata.timestamp });
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 95 });
  return async () => {
    const end = Date.now() / 1000;
    await cdp.send('Page.stopScreencast');
    const lines = frames.map(({ file, at }, i) => `file '${file}'\nduration ${Math.max(0.001, (frames[i + 1]?.at ?? end) - at).toFixed(4)}`);
    const list = path.join(dir, 'frames.txt');
    fs.writeFileSync(list, `${lines.join('\n')}\nfile '${frames.at(-1).file}'\n`);
    return list;
  };
}

function encode(list) {
  execFileSync(FFMPEG, [
    '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-vf', `fps=${FPS},scale=${WIDTH}:-2:flags=lanczos`,
    '-c:v', 'libwebp', '-q:v', '68', '-compression_level', '4', '-loop', '0', '-an', DEMO,
  ], { stdio: 'inherit' });
}

async function still(page, name) {
  const png = path.join(MEDIA, `${name}.png`);
  await page.evaluate(() => { document.getElementById('demoPointer').style.visibility = 'hidden'; });
  await page.screenshot({ path: png });
  await page.evaluate(() => { document.getElementById('demoPointer').style.visibility = ''; });
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', png, '-c:v', 'libwebp', '-q:v', '86', path.join(MEDIA, `${name}.webp`)]);
  fs.rmSync(png);
}

async function main() {
  fs.mkdirSync(MEDIA, { recursive: true });
  const kit = await startKit();
  let list = '';
  try {
    if (!kit.calls) throw new Error('No livekit-server: install one, or set LIVEKIT_BIN');
    const [ana, ben, cleo] = await Promise.all(['ana', 'ben', 'cleo'].map((who) => kit.person(who)));
    await ana.context().addInitScript(drawPointer);
    await Promise.all([ana.goto(`${BASE}/files/`), ben.goto(`${BASE}/chat`), cleo.goto(`${BASE}/chat`)]);
    await ben.getByText(GROUP).first().click();
    await ana.getByText('Launch notes.md').first().waitFor();
    await cleo.getByText(GROUP).first().waitFor();
    await ana.mouse.move(640, 420);
    await sleep(1500);

    const cut = await film(ana, path.join(kit.dir, 'frames'));
    await sleep(900);
    await glideAndClick(ana, ana.locator('.shell-rail').getByText('Lists', { exact: true }));
    await sleep(700);
    await glideAndClick(ana, ana.getByText('Lisbon trip').first());
    await sleep(1500);
    await glideAndClick(ana, ana.locator('.shell-rail').getByText('Chat', { exact: true }));
    await glideAndClick(ana, ana.getByText(GROUP).first());
    await sleep(900);
    await ben.getByRole('button', { name: /video call/i }).first().click();
    await ana.locator('.chat-ring-accept').waitFor();
    await sleep(1100);
    await Promise.all([glideAndClick(ana, '.chat-ring-accept'), cleo.locator('.chat-ring-accept').click()]);
    await ana.locator('#chatCallRemoteGrid .has-video').nth(1).waitFor({ timeout: 15_000 });
    await sleep(2600);
    await still(ana, 'call');
    await glideAndClick(ana, '#chatCallReactBtn');
    await sleep(350);
    await glideAndClick(ana, '[data-react="🎉"]');
    await sleep(900);
    await glideAndClick(ana, '#chatCallChatBtn');
    await sleep(1800);
    await glideAndClick(ana, '#chatCallMinimizeBtn');
    await sleep(700);
    await glideAndClick(ana, ana.locator('.shell-rail').getByText('Polls', { exact: true }));
    await sleep(700);
    await glideAndClick(ana, ana.getByText('Team lunch on Friday?').first());
    await sleep(1800);
    list = await cut();
    await still(ana, 'workspace');
    encode(list);
  } finally {
    await kit.stop();
  }
  for (const file of [DEMO, ...['call', 'workspace'].map((name) => path.join(MEDIA, `${name}.webp`))]) {
    console.log(`${path.relative(REPO, file)}: ${(fs.statSync(file).size / 1024 / 1024).toFixed(2)} MB`);
  }
}

await main();
