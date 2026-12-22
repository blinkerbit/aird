// The slow jobs, as plain functions the worker runs (./worker.ts) and the page
// runs itself when there is no worker (tests, or a worker that failed to load).
import { argon2idHere, type Argon2Params } from './crypto/argon2';
import { wrap } from './crypto/kem';
import type { Wrap } from './types';

export interface HeavyApi {
  argon2id(password: Uint8Array, salt: Uint8Array, params: Argon2Params): Promise<Uint8Array>;
  /** The same secret wrapped for many public keys, each with its own context. */
  wrapMany(secret: Uint8Array, targets: readonly { readonly publicKey: Uint8Array; readonly ctx: string }[]): Promise<Wrap[]>;
  ping(): string;
}

export const heavyApi: HeavyApi = {
  argon2id: argon2idHere,
  async wrapMany(secret, targets) {
    const out: Wrap[] = [];
    for (const target of targets) out.push(await wrap(target.publicKey, secret, target.ctx));
    return out;
  },
  ping: () => 'pong',
};
