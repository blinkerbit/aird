// A QR code as one SVG path, for the authenticator setup (loaded only when a
// code is shown). Same drawing as the P2P share page's.
import { create } from 'qrcode/lib/core/qrcode';

/** Light modules around the code, as scanners need. */
const QUIET = 4;

export interface QrShape {
  readonly size: number;
  readonly path: string;
}

/** `text` as a QR code ('M': otpauth addresses are long, and nothing covers this one). */
export function qrShape(text: string): QrShape {
  const { size, data } = create(text, { errorCorrectionLevel: 'M' }).modules;
  let path = '';
  for (let row = 0; row < size; row += 1) {
    let col = 0;
    while (col < size) {
      if (!data[row * size + col]) {
        col += 1;
        continue;
      }
      const start = col;
      while (col < size && data[row * size + col]) col += 1;
      path += `M${start + QUIET} ${row + QUIET}h${col - start}v1h-${col - start}z`;
    }
  }
  return { size: size + QUIET * 2, path };
}
