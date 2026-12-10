// Icons only Admin uses, registered when its screen loads. Path data: Lucide
// (ISC licence, https://lucide.dev).
import { Activity, FolderTree, HardDrive, IdCard, KeyRound, LayoutDashboard, MailPlus, Network, Pause, Play, Puzzle, RotateCw, Scale, ScrollText, Server, Tags, UserCog, UserX } from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

/** Call from the screen's module (the package has no side effects, so a bare import would be dropped). */
export function registerAdminIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    activity: Activity,
    'folder-tree': FolderTree,
    'hard-drive': HardDrive,
    'id-card': IdCard,
    'key-round': KeyRound,
    'layout-dashboard': LayoutDashboard,
    'mail-plus': MailPlus,
    network: Network,
    pause: Pause,
    play: Play,
    puzzle: Puzzle,
    'rotate-cw': RotateCw,
    scale: Scale,
    'scroll-text': ScrollText,
    server: Server,
    tags: Tags,
    'user-cog': UserCog,
    'user-x': UserX,
  });
}
