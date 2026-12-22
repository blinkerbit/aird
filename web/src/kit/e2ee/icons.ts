// Icons only the E2EE parts use, registered when one of them first draws.
// Path data: Lucide (ISC licence, https://lucide.dev).
import { Fingerprint, KeyRound, Laptop, LockKeyhole, LogIn, QrCode, ScanQrCode, ShieldCheck, ShieldOff, Smartphone } from 'lucide';
import { registerIcons } from '../icons';

let done = false;

/** Call before drawing (the package has no side effects, so a bare import would be dropped). */
export function registerE2EEIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    fingerprint: Fingerprint,
    'key-round': KeyRound,
    laptop: Laptop,
    'lock-keyhole': LockKeyhole,
    'log-in': LogIn,
    'qr-code': QrCode,
    'scan-qr-code': ScanQrCode,
    'shield-check': ShieldCheck,
    'shield-off': ShieldOff,
    smartphone: Smartphone,
  });
}
