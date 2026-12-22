// The code that locks an emailed recovery kit: 10 characters from an
// alphabet without look-alikes (no 0/O, 1/I/L), shown on screen and never
// sent. 31 symbols × 10 is about 50 bits, on top of the kit's own Argon2 lock
// (lib/e2ee kitBlob).
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LENGTH = 10;

/** A fresh code. Bytes past the last whole multiple of the alphabet are drawn again, so every symbol is as likely. */
export function makeCode(length = CODE_LENGTH, random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (bytes) => crypto.getRandomValues(bytes)): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = '';
  while (code.length < length) {
    for (const byte of random(new Uint8Array(length * 2))) {
      if (byte >= limit) continue;
      code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (code.length === length) break;
    }
  }
  return code;
}

/** "ABCDE FGHJK": two groups, easier to copy by hand. */
export function formatCode(code: string): string {
  const half = Math.ceil(code.length / 2);
  return `${code.slice(0, half)} ${code.slice(half)}`;
}
