// A throwaway Aird for the README demo: fake people in a temporary folder, on
// loopback, with real LiveKit calls when a livekit-server binary is around
// (LIVEKIT_BIN, or on PATH). Used by scripts/record-demo.mjs.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { chromium } from 'playwright';
import { drawCameras } from './cameras.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FFMPEG = ffmpegInstaller.path;
const PORT = 9876;
const LIVEKIT_PORT = 9877;
export const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'Demo-only-passw0rd!'; // the same as scripts/demo/seed.py
const LIVEKIT_KEY = 'demo';
const LIVEKIT_SECRET = 'demo-only-not-a-secret-loopback-livekit';

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Playwright's Chromium, or the one AIRD_CHROMIUM names (an executable's path). */
function launch(args = []) {
  const executablePath = process.env.AIRD_CHROMIUM;
  return chromium.launch({ ...(executablePath ? { executablePath } : { channel: 'chromium' }), args });
}

function python() {
  const venv = path.join(REPO, '.venv', 'bin', 'python');
  return process.env.AIRD_PYTHON || (fs.existsSync(venv) ? venv : 'python3');
}

function livekitBinary() {
  const bin = process.env.LIVEKIT_BIN || 'livekit-server';
  return spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0 ? bin : '';
}

async function waitFor(url) {
  for (let i = 0; i < 150; i += 1) {
    try {
      if ((await fetch(url)).ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error(`${url} did not answer; see the logs in the demo folder`);
}

/** Start everything. `kit.person(name, options)` is a signed-in page; always call `kit.stop()`. */
export async function startKit() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aird-demo-'));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root);
  const children = [];
  const browsers = [];
  const run = (name, command, args, env) => {
    const log = fs.openSync(path.join(dir, `${name}.log`), 'w');
    const child = spawn(command, args, { cwd: REPO, env, stdio: ['ignore', log, log] });
    children.push(child);
  };
  const stop = async () => {
    await Promise.all(browsers.map((b) => b.close().catch(() => {})));
    await Promise.all(children.map((child) => new Promise((resolve) => {
      if (child.exitCode !== null) { resolve(); return; }
      child.once('exit', resolve);
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    })));
    if (!process.env.AIRD_DEMO_KEEP) fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    const livekit = livekitBinary();
    const env = {
      ...process.env,
      AIRD_DEMO: '1',
      HOME: dir,
      XDG_DATA_HOME: path.join(dir, 'data'),
      AIRD_BIND_ADDRESS: '127.0.0.1',
      AIRD_MAIL_ENV: path.join(dir, 'none.env'),
      ...(livekit && {
        LIVEKIT_URL: `ws://127.0.0.1:${LIVEKIT_PORT}`,
        LIVEKIT_API_KEY: LIVEKIT_KEY,
        LIVEKIT_API_SECRET: LIVEKIT_SECRET,
      }),
    };
    execFileSync(python(), [path.join(REPO, 'scripts/demo/seed.py'), root], { cwd: REPO, env, stdio: 'inherit' });
    run('aird', python(), ['-m', 'aird', '--root', root, '--port', String(PORT), '-mu', '--workers', '1'], env);
    if (livekit) {
      const config = {
        port: LIVEKIT_PORT,
        bind_addresses: ['127.0.0.1'],
        rtc: { tcp_port: 9878, udp_port: 9879, node_ip: '127.0.0.1', use_external_ip: false, enable_loopback_candidate: true },
        keys: { [LIVEKIT_KEY]: LIVEKIT_SECRET },
      };
      run('livekit', livekit, ['--config-body', JSON.stringify(config)], process.env);
    }
    const drawing = await launch();
    browsers.push(drawing);
    const [cameras] = await Promise.all([
      livekit ? drawCameras(drawing, FFMPEG, path.join(dir, 'cameras')) : {},
      waitFor(`${BASE}/health`),
    ]);

    const person = async (name, options = {}) => {
      // Each person is a browser of their own: the fake camera is set per browser.
      const browser = await launch([
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        ...(cameras[name] ? [`--use-file-for-fake-video-capture=${cameras[name]}`] : []),
      ]);
      browsers.push(browser);
      const { theme = 'glass', ...rest } = options;
      const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, permissions: ['camera', 'microphone'], ...rest });
      await context.addCookies([{ name: 'aird_theme', value: theme, url: BASE }]);
      const page = await context.newPage();
      await page.goto(`${BASE}/login`);
      await page.fill('#local-username', name);
      await page.fill('#local-pwd', PASSWORD);
      await page.click('#form-creds button[type="submit"]');
      await page.waitForURL((url) => !url.pathname.startsWith('/login'));
      return page;
    };
    return { dir, calls: Boolean(livekit), person, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
