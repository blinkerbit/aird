// Out of office: the JMAP VacationResponse (on or off, from and until, a
// subject and a message). Stalwart sends it at most once a week per sender.
import { useEffect, useState } from 'preact/hooks';
import { getEngine, useQuery, useRecord } from '@engine';
import type { DataRecord } from '@engine';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Check, TextField } from '@kit/field';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { localTimeZone, todayIn, toInstant, zonedParts, type PlainDate, type PlainTime } from '@lib/time';
import { t } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { RichField } from '../RichField';
import { SettingsGroup } from '../rows';

export type Vacation = DataRecord & {
  readonly isEnabled?: boolean;
  readonly fromDate?: string | null;
  readonly toDate?: string | null;
  readonly subject?: string | null;
  readonly textBody?: string | null;
  readonly htmlBody?: string | null;
};

interface Draft {
  isEnabled: boolean;
  from: { date: PlainDate; time: PlainTime } | null;
  until: { date: PlainDate; time: PlainTime } | null;
  subject: string;
  html: string;
  text: string;
}

const where = (account: string) => ({ source: 'jmap', account, type: 'VacationResponse' }) as const;

function split(utc: string | null | undefined): { date: PlainDate; time: PlainTime } | null {
  if (!utc) return null;
  const when = Date.parse(utc);
  return Number.isNaN(when) ? null : zonedParts(when, localTimeZone());
}

const toUtc = (part: { date: PlainDate; time: PlainTime } | null) => (part ? new Date(toInstant(part.date, part.time, localTimeZone())).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);

function draftOf(record: Vacation | null): Draft {
  return {
    isEnabled: record?.isEnabled ?? false,
    from: split(record?.fromDate),
    until: split(record?.toDate),
    subject: record?.subject ?? '',
    html: record?.htmlBody ?? '',
    text: record?.textBody ?? '',
  };
}

/** The account's away reply, live (null while it loads or when the server has none). */
export function useVacation(account: string | null): { record: Vacation | null; status: string } {
  const state = useQuery(account ? where(account) : null);
  const { record } = useRecord<Vacation>(account ? where(account) : null, state.ids[0] ?? null);
  return { record: record ?? null, status: state.status };
}

export function VacationPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const account = accounts.find((item) => item.isPrimary) ?? accounts[0];
  const { record, status } = useVacation(account?.id ?? null);
  const [draft, setDraft] = useState<Draft>(() => draftOf(record));
  const [touched, setTouched] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  useEffect(() => {
    if (!touched) {
      setDraft(draftOf(record));
      setEditorKey((key) => key + 1);
    }
  }, [JSON.stringify(record)]);
  const patch = (part: Partial<Draft>) => {
    setTouched(true);
    setDraft((now) => ({ ...now, ...part }));
  };
  const fromMs = draft.from ? toInstant(draft.from.date, draft.from.time, localTimeZone()) : null;
  const untilMs = draft.until ? toInstant(draft.until.date, draft.until.time, localTimeZone()) : null;
  const rangeError = fromMs !== null && untilMs !== null && untilMs <= fromMs ? t('mail.vacation.rangeError') : null;
  const emptyError = draft.isEnabled && !draft.text.trim() ? t('mail.vacation.emptyError') : null;

  if (!account) return null;
  if (status === 'error') return <ErrorState title={t('mail.vacation.loadFailed')} />;
  if (!record && status !== 'ready') return <Skeleton lines={6} />;

  const save = async () => {
    const change = getEngine().change({
      ...where(account.id),
      update: { [record?.id ?? 'singleton']: { isEnabled: draft.isEnabled, fromDate: toUtc(draft.from), toDate: toUtc(draft.until), subject: draft.subject.trim() || null, textBody: draft.text || null, htmlBody: draft.html || null } },
      label: t('mail.vacation.saving'),
    });
    try {
      await change.done;
      setTouched(false);
      toast({ message: t(draft.isEnabled ? 'mail.vacation.savedOn' : 'mail.vacation.savedOff'), tone: 'success' });
    } catch (error) {
      toast({ message: t('mail.vacation.saveFailed'), tone: 'error' });
      throw error;
    }
  };

  const today = todayIn();
  const nine = { hour: 9, minute: 0 } as PlainTime;

  return (
    <SettingsGroup title={t('mail.vacation.title')} hint={t('mail.vacation.hint')}>
      <div class="mail-settings-row">
        <Check variant="switch" label={t('mail.vacation.on')} description={t('mail.vacation.onHint')} checked={draft.isEnabled} onChange={(isEnabled) => patch({ isEnabled })} />
      </div>
      <div class="mail-settings-row mail-vacation-dates">
        <Check label={t('mail.vacation.fromOn')} checked={!!draft.from} onChange={(on) => patch({ from: on ? { date: today, time: nine } : null })} />
        {draft.from ? (
          <div class="mail-rule-grid">
            <DateField label={t('mail.vacation.fromDate')} value={draft.from.date} onValue={(date) => date && patch({ from: { date, time: draft.from?.time ?? nine } })} />
            <TimeField label={t('mail.vacation.fromTime')} value={draft.from.time} onValue={(time) => time && patch({ from: { date: draft.from?.date ?? today, time } })} />
          </div>
        ) : null}
        <Check label={t('mail.vacation.untilOn')} checked={!!draft.until} onChange={(on) => patch({ until: on ? { date: today, time: { hour: 18, minute: 0 } as PlainTime } : null })} />
        {draft.until ? (
          <div class="mail-rule-grid">
            <DateField label={t('mail.vacation.untilDate')} value={draft.until.date} onValue={(date) => date && patch({ until: { date, time: draft.until?.time ?? nine } })} />
            <TimeField label={t('mail.vacation.untilTime')} value={draft.until.time} error={rangeError} onValue={(time) => time && patch({ until: { date: draft.until?.date ?? today, time } })} />
          </div>
        ) : null}
      </div>
      <div class="mail-settings-row">
        <TextField label={t('mail.vacation.subject')} placeholder={t('mail.vacation.subjectPlaceholder')} value={draft.subject} onValue={(subject) => patch({ subject })} />
      </div>
      <div class="mail-settings-row">
        <RichField key={editorKey} label={t('mail.vacation.message')} html={draft.html || (draft.text ? `<p>${draft.text.replaceAll('<', '&lt;').replaceAll('\n', '<br>')}</p>` : '')} placeholder={t('mail.vacation.messagePlaceholder')} onChange={(html, text) => patch({ html: text.trim() ? html : '', text })} />
        {emptyError ? (
          <p class="mail-settings-error" role="alert">
            {emptyError}
          </p>
        ) : null}
      </div>
      <div class="mail-settings-row-actions">
        <Button
          variant="ghost"
          size="sm"
          disabled={!touched}
          onClick={() => {
            setTouched(false);
            setDraft(draftOf(record));
            setEditorKey((key) => key + 1);
          }}
        >
          {t('mail.settings.revert')}
        </Button>
        <Button variant="primary" size="sm" disabled={!touched || !!rangeError || !!emptyError} onClick={save}>
          {t('mail.settings.save')}
        </Button>
      </div>
    </SettingsGroup>
  );
}
