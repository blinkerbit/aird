// One end-to-end run at a time: the server is shared with production, and all
// worktrees share one staging Stalwart. The lock records the owner's pid and is
// taken over when that process is gone.
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const lockFile = path.join(homedir(), '.cache', 'aird-next', 'e2e.lock');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export default function globalSetup(): () => void {
  mkdirSync(path.dirname(lockFile), { recursive: true });
  try {
    const fd = openSync(lockFile, 'wx');
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    const holder = Number(readFileSync(lockFile, 'utf8'));
    if (holder && alive(holder)) {
      throw new Error(`Another e2e run (pid ${holder}) holds ${lockFile}. Wait for it to finish.`);
    }
    rmSync(lockFile);
    return globalSetup();
  }
  return () => rmSync(lockFile, { force: true });
}
