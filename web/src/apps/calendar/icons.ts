// Icons only the calendar uses, registered when its screen loads (a call, not
// an import for side effects: the package is marked side-effect free).
import { Cake, CalendarCheck, CalendarPlus, CalendarX, Plane, Repeat } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerCalendarIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    repeat: Repeat,
    'calendar-plus': CalendarPlus,
    'calendar-check': CalendarCheck,
    'calendar-x': CalendarX,
    cake: Cake,
    plane: Plane,
  });
}
