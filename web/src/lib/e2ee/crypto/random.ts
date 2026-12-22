// Every random byte lib/e2ee uses comes from here, so tests and the vectors
// can swap in a fixed source (setRandomSource) and get the same bytes each run.
// Functions that need randomness also take an Rng argument for the same reason.
import { concat, u32be, utf8 } from './bytes';
import { sha256 } from './hash';

export type Rng = (length: number) => Uint8Array<ArrayBuffer>;

/** The browser's CSPRNG (getRandomValues takes at most 65536 bytes a call). */
export const systemRandom: Rng = (length) => {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(length, at + 65536)));
  return out;
};

let source: Rng = systemRandom;

/** Random bytes from the current source. */
export const randomBytes: Rng = (length) => source(length);

/** Tests and vectors only: replace the source (null puts the CSPRNG back). */
export function setRandomSource(next: Rng | null): void {
  source = next ?? systemRandom;
}

/**
 * A deterministic byte stream for tests and vectors, NEVER for real keys:
 * block i = SHA-256(utf8("aird-e2ee/test-drbg/" + seed) || uint32be(i)).
 */
export function testDrbg(seed: string): Rng {
  const base = utf8(`aird-e2ee/test-drbg/${seed}`);
  let counter = 0;
  let buffer = new Uint8Array(0);
  return (length) => {
    while (buffer.length < length) buffer = concat(buffer, sha256(concat(base, u32be(counter++))));
    const out = buffer.slice(0, length);
    buffer = buffer.slice(length);
    return out;
  };
}
