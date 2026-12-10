// GET /api/account/help (aird/next/account/help.py): the support address and
// how to reach your mailbox from other mail apps. The format is the shared
// AccountHelp definition (aird/next/contracts/wire.schema.json).
import type { AccountHelp } from '@contracts/wire.generated';
import { getEngine } from '@engine';

export type { HelpMail, HelpServer } from '@contracts/wire.generated';
/** mail is null while Aird mail is off; mail.address is null before Aird has made the mailbox. */
export type HelpFacts = AccountHelp;

export function loadHelp(): Promise<HelpFacts> {
  return getEngine().http.get<HelpFacts>('/api/account/help');
}
