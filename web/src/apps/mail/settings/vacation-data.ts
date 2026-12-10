// The account's VacationResponse (the server's out-of-office reply), live:
// read by the settings page and by the "You're out of office" banner.
import { useQuery, useRecord } from '@engine';
import type { DataRecord } from '@engine';

export type Vacation = DataRecord & {
  readonly isEnabled?: boolean;
  readonly fromDate?: string | null;
  readonly toDate?: string | null;
  readonly subject?: string | null;
  readonly textBody?: string | null;
  readonly htmlBody?: string | null;
};

export const vacationWhere = (account: string) => ({ source: 'jmap', account, type: 'VacationResponse' }) as const;

/** The account's away reply, live (null while it loads or when the server has none). */
export function useVacation(account: string | null): { record: Vacation | null; status: string } {
  const state = useQuery(account ? vacationWhere(account) : null);
  const { record } = useRecord<Vacation>(account ? vacationWhere(account) : null, state.ids[0] ?? null);
  return { record: record ?? null, status: state.status };
}
