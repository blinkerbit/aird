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
  ports: { edge: number; aird: number; fake_authentik: number; dead_end: number };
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

let cached: KitInfo | undefined;

export function kitInfo(): KitInfo {
  if (cached) return cached;
  const file = path.join(cacheRoot, path.basename(checkoutRoot), 'info.json');
  if (!existsSync(file)) {
    throw new Error(`No staging kit for ${checkoutRoot}: run scripts/staging/up.sh first (looked for ${file}).`);
  }
  const info = JSON.parse(readFileSync(file, 'utf8')) as KitInfo;
  if (path.resolve(info.checkout) !== checkoutRoot) {
    throw new Error(`${file} belongs to ${info.checkout}, not ${checkoutRoot}; rename one of the checkouts.`);
  }
  cached = info;
  return info;
}

/** AIRD_E2E_BASE_URL when set, else this checkout's kit (slot 0, ~/aird-next, is 28600). */
export function stagingBaseURL(): string {
  return process.env.AIRD_E2E_BASE_URL ?? kitInfo().base_url;
}
