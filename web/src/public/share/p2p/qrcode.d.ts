// The QR encoder inside the 'qrcode' package (no renderer, no canvas).
declare module 'qrcode/lib/core/qrcode' {
  interface QRModules {
    /** Modules per side. */
    readonly size: number;
    /** size × size, row by row: 1 dark, 0 light. */
    readonly data: Uint8Array;
  }
  interface QRSymbol {
    readonly modules: QRModules;
    readonly version: number;
  }
  export function create(text: string, options?: { readonly errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H' }): QRSymbol;
}
