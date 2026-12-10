// Which JMAP accounts have contacts (your own, and shared mailboxes' books),
// and which account to use for mail and calendar activity.
import { useEffect, useState } from 'preact/hooks';
import { CAPABILITIES, getEngine, isEngineError, type EngineErrorInfo, type JmapSession } from '@engine';

export interface ContactsAccount {
  readonly id: string;
  readonly name: string;
  readonly isPersonal: boolean;
  readonly readOnly: boolean;
}

export interface Accounts {
  readonly status: 'loading' | 'ready' | 'error';
  readonly error: EngineErrorInfo | null;
  readonly list: readonly ContactsAccount[];
  /** The account contacts open in by default. */
  readonly primary: string | null;
  readonly mail: string | null;
  readonly calendar: string | null;
}

const LOADING: Accounts = { status: 'loading', error: null, list: [], primary: null, mail: null, calendar: null };

export function accountsFrom(session: JmapSession): Accounts {
  const list = Object.entries(session.accounts)
    .filter(([, account]) => CAPABILITIES.contacts in account.accountCapabilities)
    .map(([id, account]) => ({ id, name: account.name, isPersonal: account.isPersonal, readOnly: account.isReadOnly }))
    .sort((a, b) => Number(b.isPersonal) - Number(a.isPersonal) || a.name.localeCompare(b.name));
  return {
    status: 'ready',
    error: null,
    list,
    primary: session.primaryAccounts[CAPABILITIES.contacts] ?? list[0]?.id ?? null,
    mail: session.primaryAccounts[CAPABILITIES.mail] ?? null,
    calendar: session.primaryAccounts[CAPABILITIES.calendars] ?? null,
  };
}

function errorInfo(error: unknown): EngineErrorInfo {
  return isEngineError(error) ? { code: error.code, message: error.message } : { code: 'unavailable', message: String(error) };
}

export function useAccounts(): Accounts & { retry: () => void } {
  const [state, setState] = useState<Accounts>(LOADING);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    getEngine()
      .jmapSession()
      .then((session) => live && setState(accountsFrom(session)))
      .catch((error: unknown) => live && setState({ ...LOADING, status: 'error', error: errorInfo(error) }));
    return () => {
      live = false;
    };
  }, [attempt]);
  return { ...state, retry: () => setAttempt((count) => count + 1) };
}
