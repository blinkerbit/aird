// Icons only Help uses, registered when its screen loads. Path data: Lucide
// (ISC licence, https://lucide.dev).
import { LifeBuoy } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

/** Call from the screen's module (the package has no side effects, so a bare import would be dropped). */
export function registerHelpIcons(): void {
  if (done) return;
  done = true;
  registerIcons({ 'life-buoy': LifeBuoy });
}
