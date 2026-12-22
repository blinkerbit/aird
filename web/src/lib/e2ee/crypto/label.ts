// L(label): the purpose prefix every key derivation, signature and AAD starts
// with (format §0), so a value made for one purpose can't be used for another.
import { utf8 } from './bytes';

export const LABEL_PREFIX = 'aird-e2ee/v1/';

export function L(label: string): Uint8Array<ArrayBuffer> {
  return utf8(LABEL_PREFIX + label);
}
