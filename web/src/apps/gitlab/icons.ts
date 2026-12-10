// Icons only the GitLab page uses, registered when its screen loads (a call,
// not an import for side effects: the package is marked side-effect free).
// Lucide has no GitLab mark; these say what each part does instead.
import {
  CircleDashed,
  CircleDot,
  FolderUp,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Kanban,
  KeyRound,
  LayoutDashboard,
  MessageSquare,
  MessageSquareShare,
  Unlink,
} from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerGitlabIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    'circle-dashed': CircleDashed,
    'circle-dot': CircleDot,
    'folder-up': FolderUp,
    'git-branch': GitBranch,
    'git-merge': GitMerge,
    'git-pull-request': GitPullRequest,
    kanban: Kanban,
    'key-round': KeyRound,
    'layout-dashboard': LayoutDashboard,
    'message-square': MessageSquare,
    'message-square-share': MessageSquareShare,
    unlink: Unlink,
  });
}
