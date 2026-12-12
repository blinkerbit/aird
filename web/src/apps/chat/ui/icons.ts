// Icons chat needs beyond the kit's core set (Lucide, ISC licence).
// Call registerChatIcons from a module that is used. A bare import is dropped.
import { ALargeSmall, BetweenHorizontalEnd, BetweenVerticalEnd, Bold, Code, Italic, List, ListOrdered, Pause, PhoneOff, Play, Square, Strikethrough, Table, Trash2, Underline } from 'lucide';
import { registerIcons, type IconNode } from '@kit/icons';

// The letters GIF. Same stroke style as the other toolbar icons.
const GIF: IconNode = [
  ['path', { d: 'M8 8H6a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h2v-4H7' }],
  ['path', { d: 'M12 8v8' }],
  ['path', { d: 'M16 12h3' }],
  ['path', { d: 'M20 8h-4v8' }],
];

let done = false;

export function registerChatIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    'a-large-small': ALargeSmall,
    'between-horizontal-end': BetweenHorizontalEnd,
    'between-vertical-end': BetweenVerticalEnd,
    bold: Bold,
    code: Code,
    gif: GIF,
    italic: Italic,
    list: List,
    'list-ordered': ListOrdered,
    pause: Pause,
    'phone-off': PhoneOff,
    play: Play,
    square: Square,
    strikethrough: Strikethrough,
    table: Table,
    'trash-2': Trash2,
    underline: Underline,
  });
}
