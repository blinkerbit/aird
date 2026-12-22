// The admin lock on a managed account (format §3.2, docs/e2ee-admin-recovery.md
// §2.2, §6). Once this device is on, and after each /me refresh
// (account/start.ts tells index.ts), it checks the server's recovery key
// (./adminkey, §2.3) and adds the lock silently with POST /api/keys/unlocks.
// When the account still had a lock for an older key, the server drops that
// one, and the account rotates here so the old kit opens nothing current.
// A refused key adds nothing and is only logged: the person sees nothing.
import { getMe, postUnlock } from '../api';
import { isE2EEError } from '../errors';
import { getAdminPin } from '../store';
import type { MeInfo } from '../types';
import { acceptAdminKey, adminUnlock } from './adminkey';
import { rotateNow } from './rotate';
import { currentSession, meSignal, stateSignal } from './session';
import { refreshState } from './start';

export type AdminLockSync = 'added' | 'swapped' | 'none' | 'refused';

/** Syncs run one after another, each with the /me it was given (a later refresh never waits on a stale answer). */
let queue: Promise<unknown> = Promise.resolve();

async function sync(given: MeInfo | null): Promise<AdminLockSync> {
  const session = currentSession();
  if (!session || stateSignal.value !== 'on') return 'none';
  const { user } = session;
  let me = given;
  if (!me) {
    me = await getMe();
    meSignal.value = me;
  }
  // A rotation the server asked for goes first (it runs now); the refresh after it comes back here.
  if (me.state !== 'on' || me.rotateNeeded) return 'none';
  const offered = me.adminRecovery;
  if (!offered?.key) return 'none';
  const locks = (me.unlocks ?? []).filter((unlock) => unlock.kind === 'admin');
  const has = offered.has && locks.some((unlock) => unlock.id === offered.key.record?.id && unlock.pub === offered.key.record?.pub);
  // Nothing to add, and this device already knows the key.
  if (has && (await getAdminPin(user))?.id === offered.key.record?.id) return 'none';
  let record;
  try {
    ({ record } = await acceptAdminKey(user, offered.key));
  } catch (error) {
    if (!isE2EEError(error, 'admin_key_refused')) throw error;
    console.warn('aird e2ee: the admin recovery key was refused; no admin lock added', error);
    return 'refused';
  }
  if (has) return 'none';
  // The account may have rotated while the key was checked: lock the AMK it has now.
  const open = currentSession();
  if (open?.user !== user || stateSignal.value !== 'on') return 'none';
  await postUnlock(await adminUnlock(user, record, open.amk, open.keyring.newest()));
  if (!locks.some((unlock) => unlock.id !== record.id)) {
    void refreshState().catch(() => undefined);
    return 'added';
  }
  // The server dropped the lock for the old key: a new AMK, so the old kit opens nothing current.
  await rotateNow().catch((error: unknown) => {
    console.warn('aird e2ee: rotation after the admin recovery key changed failed (the next start tries again)', error);
  });
  return 'swapped';
}

function run(me: MeInfo | null): Promise<AdminLockSync> {
  const next = queue.then(() => sync(me));
  queue = next.catch(() => undefined);
  return next;
}

/**
 * Read /api/keys/me, check the server's admin recovery key and add this
 * account's admin lock for it when it's missing (docs/e2ee-admin-recovery.md
 * §6). 'none': nothing to do (not managed, no key, already locked, a rotation
 * due first, or this device isn't on). One at a time: a call while one runs
 * waits for it.
 */
export function syncAdminLock(): Promise<AdminLockSync> {
  return run(null);
}

/** The same with the /me account/start.ts just read and applied (no second read). */
export function syncAdminLockAfter(me: MeInfo): Promise<AdminLockSync> {
  return run(me);
}
