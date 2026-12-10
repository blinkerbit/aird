// GET /api/account/help (aird/next/account/help.py): the support address and
// how to reach your mailbox from other mail apps.
import { getEngine } from '@engine';

export interface HelpServer {
  readonly host: string;
  readonly port: number;
  readonly security: 'ssl' | 'starttls';
}

export interface HelpMail {
  /** The person's own mailbox, or null before Aird has made one. */
  readonly address: string | null;
  readonly domain: string;
  readonly imap: HelpServer;
  readonly smtp: HelpServer;
  readonly caldav: string;
  readonly quotaBytes: number;
  readonly sendPerDay: number;
}

export interface HelpFacts {
  readonly support: string;
  /** null while Aird mail is off. */
  readonly mail: HelpMail | null;
}

export function loadHelp(): Promise<HelpFacts> {
  return getEngine().http.get<HelpFacts>('/api/account/help');
}
