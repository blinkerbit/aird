// Icons only Files uses, registered when its screens load (a call, not an
// import for side effects: the package is marked side-effect free).
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  Cloud,
  CornerLeftUp,
  FileAudio,
  FileCode,
  FileImage,
  FileVideo,
  Files,
  FolderInput,
  FolderPlus,
  FolderUp,
  GitBranch,
  HardDrive,
  ImageOff,
  LayoutGrid,
  List,
  ListOrdered,
  Pause,
  Play,
  RotateCw,
  Save,
  ScrollText,
  StarOff,
  WrapText,
  ZoomIn,
  ZoomOut,
} from 'lucide';
import { registerIcons } from '@kit/icons';

let done = false;

export function registerFilesIcons(): void {
  if (done) return;
  done = true;
  registerIcons({
    'arrow-down': ArrowDown,
    'arrow-down-to-line': ArrowDownToLine,
    'arrow-up': ArrowUp,
    'arrow-up-to-line': ArrowUpToLine,
    cloud: Cloud,
    'corner-left-up': CornerLeftUp,
    'file-audio': FileAudio,
    'file-code': FileCode,
    'file-image': FileImage,
    'file-video': FileVideo,
    files: Files,
    'folder-input': FolderInput,
    'folder-plus': FolderPlus,
    'folder-up': FolderUp,
    'git-branch': GitBranch,
    'hard-drive': HardDrive,
    'image-off': ImageOff,
    'layout-grid': LayoutGrid,
    list: List,
    'list-ordered': ListOrdered,
    pause: Pause,
    play: Play,
    'rotate-cw': RotateCw,
    save: Save,
    'scroll-text': ScrollText,
    'star-off': StarOff,
    'wrap-text': WrapText,
    'zoom-in': ZoomIn,
    'zoom-out': ZoomOut,
  });
}
