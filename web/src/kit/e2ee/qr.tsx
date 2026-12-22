// QR codes for the key screens: a device's approval code, a safety number,
// and the recovery kit (whose PDF draws the same modules as rectangles). One
// SVG path, like Profile's authenticator code. Loaded only by those screens.
import { create } from 'qrcode/lib/core/qrcode';
import { cx } from '../cx';

/** Light modules around the code, as scanners need. */
export const QR_QUIET = 4;

export interface QrModules {
  /** Modules per side, without the quiet zone. */
  readonly size: number;
  /** Whether the module at (row, col) is dark. */
  readonly dark: (row: number, col: number) => boolean;
}

/** `text` as QR modules ('M': enough correction for a printed page or a screen photo). */
export function qrModules(text: string): QrModules {
  const { size, data } = create(text, { errorCorrectionLevel: 'M' }).modules;
  return { size, dark: (row, col) => data[row * size + col] === 1 };
}

/** Each row's dark runs: [row, start, length], so drawings stay small. */
export function qrRuns(modules: QrModules): [number, number, number][] {
  const runs: [number, number, number][] = [];
  for (let row = 0; row < modules.size; row += 1) {
    let col = 0;
    while (col < modules.size) {
      if (!modules.dark(row, col)) {
        col += 1;
        continue;
      }
      const start = col;
      while (col < modules.size && modules.dark(row, col)) col += 1;
      runs.push([row, start, col - start]);
    }
  }
  return runs;
}

/** The code as one SVG path, quiet zone included: { size (viewBox side), path }. */
export function qrPath(text: string): { size: number; path: string } {
  const modules = qrModules(text);
  const path = qrRuns(modules)
    .map(([row, start, length]) => `M${start + QR_QUIET} ${row + QR_QUIET}h${length}v1h-${length}z`)
    .join('');
  return { size: modules.size + QR_QUIET * 2, path };
}

export interface QrCodeProps {
  text: string;
  /** What the code is, for screen readers ("Code to approve this device"). */
  label: string;
  /** CSS size of the square, default 12rem. */
  size?: string;
  class?: string;
}

export function QrCode({ text, label, size = '12rem', class: className }: Readonly<QrCodeProps>) {
  const shape = qrPath(text);
  return (
    <svg
      class={cx('e2ee-qr', className)}
      viewBox={`0 0 ${shape.size} ${shape.size}`}
      width={size}
      height={size}
      role="img"
      aria-label={label}
      shape-rendering="crispEdges"
    >
      <rect width={shape.size} height={shape.size} class="e2ee-qr-light" />
      <path d={shape.path} class="e2ee-qr-dark" />
    </svg>
  );
}
