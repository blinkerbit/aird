// This checkout's staging kit, as a test sees it: where its staging Aird
// answers and who is seeded. `scripts/staging/up.sh` writes the facts to
// ~/.cache/aird-next/staging/<checkout-name>/info.json (no secrets in it).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export type Person = 'ana' | 'ben' | 'cleo' | 'adam';
/** Signed in to the fake Authentik, but not in the `aird` group: Aird is refused. */
export type Outsider = 'eve';

export interface KitInfo {
  checkout: string;
  slot: number;
  base_url: string;
  /** The same edge over TLS and HTTP/2; its certificate is Caddy's internal CA, so set ignoreHTTPSErrors. */
  base_url_tls: string;
  ports: { edge: number; aird: number; fake_authentik: number; edge_tls: number; dead_end: number };
  /**
   * 'fake' after `AIRD_STAGING_FAKE_LIVEKIT=1 scripts/staging/up.sh`: calls ring,
   * and LiveKit is the dead-end port, so nobody can join. 'off' (or absent, from
   * an older kit): Aird answers 503 to calls.
   */
  livekit?: 'fake' | 'off';
  mail_domain: string;
  shared_mailbox: string;
  stalwart: { http: string; smtp: string; submission_tls: string; imaps: string };
  users: Record<Person, { name: string; role: 'user' | 'admin'; address: string }>;
  outsiders: Outsider[];
  state_dir: string;
  caddy_container: string;
}

/** The checkout these tests belong to (e2e/staging/ is two levels down). */
export const checkoutRoot = path.resolve(__dirname, '..', '..');

const cacheRoot = process.env.AIRD_STAGING_CACHE ?? path.join(homedir(), '.cache', 'aird-next', 'staging');

const cached = new Map<string, KitInfo>();

/** The kit of this checkout, or of another one (such as a baseline worktree) when given. */
export function kitInfo(checkout: string = checkoutRoot): KitInfo {
  const root = path.resolve(checkout);
  const known = cached.get(root);
  if (known) return known;
  const file = path.join(cacheRoot, path.basename(root), 'info.json');
  if (!existsSync(file)) {
    throw new Error(`No staging kit for ${root}: run scripts/staging/up.sh ${root} first (looked for ${file}).`);
  }
  const info = JSON.parse(readFileSync(file, 'utf8')) as KitInfo;
  if (path.resolve(info.checkout) !== root) {
    throw new Error(`${file} belongs to ${info.checkout}, not ${root}; rename one of the checkouts.`);
  }
  cached.set(root, info);
  return info;
}

/** AIRD_E2E_BASE_URL when set, else this checkout's kit (slot 0, ~/aird-next, is 28600). */
export function stagingBaseURL(): string {
  return process.env.AIRD_E2E_BASE_URL ?? kitInfo().base_url;
}
