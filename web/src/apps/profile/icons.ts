// Icons only Profile uses, registered when its screen loads. Path data: Lucide
// (ISC licence, https://lucide.dev).
import { Crop, Fingerprint, KeyRound, Laptop, MonitorSmartphone, Palette, Smartphone } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

/** Call from the screen's module (the package has no side effects, so a bare import would be dropped). */
export function registerProfileIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    crop: Crop,
    fingerprint: Fingerprint,
    'key-round': KeyRound,
    laptop: Laptop,
    'monitor-smartphone': MonitorSmartphone,
    palette: Palette,
    smartphone: Smartphone,
  });
}
