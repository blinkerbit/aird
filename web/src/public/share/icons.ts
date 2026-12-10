// Icons only Share uses (its section and its guest pages), registered when a
// screen loads: a call, not an import for side effects (the package is marked
// side-effect free).
import { ArrowDownToLine, FileQuestion, Files, KeyRound, LogIn, QrCode, RotateCcw, Unlink, Zap } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerShareIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    files: Files,
    key: KeyRound,
    'qr-code': QrCode,
    'rotate-ccw': RotateCcw,
    unlink: Unlink,
    receive: ArrowDownToLine,
    'log-in': LogIn,
    'file-question': FileQuestion,
    zap: Zap,
  });
}
