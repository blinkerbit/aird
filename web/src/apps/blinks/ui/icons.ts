// Icons Blinks needs beyond the kit's core set (Lucide, ISC licence).
// Call registerBlinkIcons from a module that is used. A bare import is dropped.
import { CircleDot, Pause, Play, Square, SwitchCamera, Type, Volume2, VolumeX } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerBlinkIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    'circle-dot': CircleDot,
    pause: Pause,
    play: Play,
    square: Square,
    'switch-camera': SwitchCamera,
    type: Type,
    'volume-2': Volume2,
    'volume-x': VolumeX,
  });
}
