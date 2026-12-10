// Out of office: the server's reply (VacationResponse: on or off, from and
// until, a subject and a message; Stalwart sends it at most once a week per
// sender), plus what the app adds (settings/away.ts): reply only to
// colleagues or only to people outside, a deputy who gets new mail while
// away, and a busy block in the calendar.
import { useEffect, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { DateField, TimeField } from '@kit/datetime';
import { Check, RadioGroup, TextField } from '@kit/field';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { formatInstant, localTimeZone, todayIn, toInstant, zonedParts, type PlainDate, type PlainTime } from '@lib/time';
import { t, useMe, useSetting } from '@shell';
import { isAddress } from '../../compose/model';
import type { MailAccount } from '../../data/accounts';
import { activeClientScript } from '../../data/rules';
import { AWAY_SETTING, domainOf, type Audience, type AwayPlan, type AwayPlans } from '../away-state';
import { applyAway, awayDraft, calendarAccount, OtherScriptError, type AwayDraft } from '../away';
import type { Template } from '../defs';
import { RichField } from '../RichField';
import { SettingsGroup } from '../rows';
import { useVacation, type Vacation } from '../vacation-data';

type Parts = { date: PlainDate; time: PlainTime };

interface Draft {
  isEnabled: boolean;
  from: Parts | null;
  until: Parts | null;
  subject: string;
  html: string;
  text: string;
  audience: Audience;
  deputy: string;
  blockCalendar: boolean;
}

type Patch = (part: Partial<Draft>) => void;

function split(utc: string | null | undefined): Parts | null {
  if (!utc) return null;
  const when = Date.parse(utc);
  return Number.isNaN(when) ? null : zonedParts(when, localTimeZone());
}

const instantOf = (part: Parts | null) => (part ? toInstant(part.date, part.time, localTimeZone()) : null);

const toUtc = (part: Parts | null) => {
  const ms = instantOf(part);
  return ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
};

function draftOf(record: Vacation | null, plan: AwayPlan | undefined, domain: string): Draft {
  const away = awayDraft(record, plan, domain);
  return {
    isEnabled: away.on,
    from: split(away.from),
    until: split(away.until),
    subject: away.subject,
    html: away.html,
    text: away.text,
    audience: away.audience,
    deputy: away.deputy,
    blockCalendar: away.blockCalendar,
  };
}

function awayOf(draft: Draft, domain: string): AwayDraft {
  const from = toUtc(draft.from);
  const until = toUtc(draft.until);
  return {
    on: draft.isEnabled,
    from,
    until,
    subject: draft.subject,
    text: draft.text,
    html: draft.html,
    audience: domain ? draft.audience : 'everyone',
    domain,
    deputy: draft.deputy.trim(),
    blockCalendar: draft.blockCalendar && !!from && !!until,
  };
}

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const BUILT_IN = [
  { id: 'away', label: 'mail.away.template.away', subject: 'mail.away.template.awaySubject', body: 'mail.away.template.awayBody' },
  { id: 'holiday', label: 'mail.away.template.holiday', subject: 'mail.away.template.holidaySubject', body: 'mail.away.template.holidayBody' },
  { id: 'travel', label: 'mail.away.template.travel', subject: 'mail.away.template.travelSubject', body: 'mail.away.template.travelBody' },
] as const;

/** A ready-made reply, with the return date and the deputy when they're set. */
export function builtInReply(id: (typeof BUILT_IN)[number]['id'], until: number | null, deputy: string): { subject: string; text: string } {
  const template = BUILT_IN.find((item) => item.id === id) ?? BUILT_IN[0];
  const parts = [t(template.body)];
  if (until !== null) parts.push(t('mail.away.template.back', { date: formatInstant(until, { weekday: 'long', day: 'numeric', month: 'long' }) }));
  if (isAddress(deputy)) parts.push(t('mail.away.template.urgent', { address: deputy }));
  return { subject: t(template.subject), text: parts.join(' ') };
}

/** The "Use a template" menu: the ready-made replies, then the person's own templates. */
function templateMenu(own: readonly Template[], until: number | null, deputy: string, fill: (subject: string, text: string, html: string) => void): MenuEntry[] {
  const builtIn = BUILT_IN.map(
    (item): MenuEntry => ({
      id: item.id,
      label: t(item.label),
      run: () => {
        const reply = builtInReply(item.id, until, deputy);
        fill(reply.subject, reply.text, `<p>${escapeHtml(reply.text)}</p>`);
      },
    }),
  );
  const mine = own
    .filter((item) => item.html || item.subject)
    .map(
      (item): MenuEntry => ({
        id: `own-${item.id}`,
        label: item.name || item.subject,
        ...(item.scope === 'company' ? { hint: t('mail.away.companyTemplate') } : {}),
        run: () => {
          const text = (new DOMParser().parseFromString(item.html, 'text/html').body.textContent ?? '').trim();
          fill(item.subject, text, text ? item.html : '');
        },
      }),
    );
  return mine.length ? [...builtIn, { kind: 'heading', label: t('mail.away.myTemplates') }, ...mine] : builtIn;
}

function deputyProblem(deputy: string, myAddress: string): string | null {
  if (!deputy) return null;
  if (!isAddress(deputy)) return t('mail.away.deputyInvalid');
  return deputy.toLowerCase() === myAddress.toLowerCase() ? t('mail.away.deputyMine') : null;
}

function savedMessage(wanted: AwayDraft): string {
  if (!wanted.on) return t('mail.vacation.savedOff');
  return wanted.audience === 'everyone' ? t('mail.vacation.savedOn') : t('mail.away.savedScoped');
}

/** The name of another app's active Sieve script, when one runs instead of the rules. */
function useOtherScript(account: string | null): string | null {
  const [other, setOther] = useState<string | null>(null);
  useEffect(() => {
    if (!account) return;
    let live = true;
    activeClientScript(account)
      .then((script) => {
        if (live) setOther(script ? script.name || t('mail.rules.otherAppUnnamed') : null);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [account]);
  return other;
}

function DateRows({ draft, patch, rangeError }: Readonly<{ draft: Draft; patch: Patch; rangeError: string | null }>) {
  const today = todayIn();
  const nine = { hour: 9, minute: 0 } as PlainTime;
  return (
    <div class="mail-settings-row mail-vacation-dates">
      <Check label={t('mail.vacation.fromOn')} checked={!!draft.from} onChange={(on) => patch({ from: on ? { date: today, time: nine } : null })} />
      {draft.from ? (
        <div class="mail-rule-grid">
          <DateField label={t('mail.vacation.fromDate')} value={draft.from.date} onValue={(date) => date && patch({ from: { date, time: draft.from?.time ?? nine } })} />
          <TimeField label={t('mail.vacation.fromTime')} value={draft.from.time} onValue={(time) => time && patch({ from: { date: draft.from?.date ?? today, time } })} />
        </div>
      ) : null}
      <Check label={t('mail.vacation.untilOn')} checked={!!draft.until} onChange={(on) => patch({ until: on ? { date: today, time: { hour: 18, minute: 0 } } : null })} />
      {draft.until ? (
        <div class="mail-rule-grid">
          <DateField label={t('mail.vacation.untilDate')} value={draft.until.date} onValue={(date) => date && patch({ until: { date, time: draft.until?.time ?? nine } })} />
          <TimeField label={t('mail.vacation.untilTime')} value={draft.until.time} error={rangeError} onValue={(time) => time && patch({ until: { date: draft.until?.date ?? today, time } })} />
        </div>
      ) : null}
    </div>
  );
}

function AudienceRow({ value, domain, blocked, onChange }: Readonly<{ value: Audience; domain: string; blocked: boolean; onChange: (audience: Audience) => void }>) {
  const off = !domain || blocked;
  return (
    <div class="mail-settings-row">
      <RadioGroup<Audience>
        label={t('mail.away.audience')}
        value={value}
        onChange={onChange}
        options={[
          { value: 'everyone', label: t('mail.away.everyone') },
          { value: 'internal', label: domain ? t('mail.away.internal', { domain }) : t('mail.away.internalNoDomain'), disabled: off },
          { value: 'external', label: domain ? t('mail.away.external', { domain }) : t('mail.away.externalNoDomain'), disabled: off },
        ]}
      />
      {value === 'everyone' ? null : <p class="mail-settings-hint">{t('mail.away.scopedHint')}</p>}
    </div>
  );
}

function CalendarRow({ draft, patch }: Readonly<{ draft: Draft; patch: Patch }>) {
  const datesSet = !!draft.from && !!draft.until;
  return (
    <div class="mail-settings-row">
      <Check
        label={t('mail.away.blockCalendar')}
        description={datesSet ? t('mail.away.blockCalendarHint') : t('mail.away.blockNeedsDates')}
        checked={draft.blockCalendar && datesSet}
        disabled={!datesSet}
        onChange={(blockCalendar) => patch({ blockCalendar })}
      />
    </div>
  );
}

async function saveAway(account: string, record: Vacation | null, plan: AwayPlan | undefined, wanted: AwayDraft): Promise<void> {
  try {
    const { calendarFailed } = await applyAway(account, record?.id ?? 'singleton', wanted, plan);
    toast({ message: savedMessage(wanted), tone: 'success' });
    if (calendarFailed) toast({ message: t('mail.away.calendarFailed'), tone: 'warning' });
  } catch (error) {
    const message = error instanceof OtherScriptError ? t('mail.away.otherAppSave', { name: error.script || t('mail.rules.otherAppUnnamed') }) : t('mail.vacation.saveFailed');
    toast({ message, tone: 'error' });
    throw error;
  }
}

export function VacationPage({ accounts }: Readonly<{ accounts: readonly MailAccount[] }>) {
  const account = accounts.find((item) => item.isPrimary) ?? accounts[0];
  const me = useMe();
  const myAddress = me?.mail.primary ?? '';
  const domain = domainOf(myAddress || account?.name);
  const { record, status } = useVacation(account?.id ?? null);
  const [plans] = useSetting<AwayPlans | null>(AWAY_SETTING);
  const [templates] = useSetting<readonly Template[] | null>('mail.templates');
  const plan = account ? plans?.[account.id] : undefined;
  const [draft, setDraft] = useState<Draft>(() => draftOf(record, plan, domain));
  const [touched, setTouched] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  // Rules can't be made while another app's filters run: making one would switch those off.
  const other = useOtherScript(account?.id ?? null);
  const hasCalendar = !!getEngine().session.value && !!calendarAccount();
  const reset = () => {
    setTouched(false);
    setDraft(draftOf(record, plan, domain));
    setEditorKey((key) => key + 1);
  };
  useEffect(() => {
    if (!touched) reset();
  }, [JSON.stringify(record), JSON.stringify(plan), domain]);
  const patch: Patch = (part) => {
    setTouched(true);
    setDraft((now) => ({ ...now, ...part }));
  };

  if (!account) return null;
  if (status === 'error') return <ErrorState title={t('mail.vacation.loadFailed')} />;
  if (!record && status !== 'ready') return <Skeleton lines={6} />;

  const fromMs = instantOf(draft.from);
  const untilMs = instantOf(draft.until);
  const rangeError = fromMs !== null && untilMs !== null && untilMs <= fromMs ? t('mail.vacation.rangeError') : null;
  const emptyError = draft.isEnabled && !draft.text.trim() ? t('mail.vacation.emptyError') : null;
  const deputyError = deputyProblem(draft.deputy.trim(), myAddress);
  const save = async () => {
    await saveAway(account.id, record, plan, awayOf(draft, domain));
    setTouched(false);
  };
  const fill = (subject: string, text: string, html: string) => {
    patch({ subject, text, html });
    setEditorKey((key) => key + 1);
  };

  return (
    <SettingsGroup
      title={t('mail.vacation.title')}
      hint={t('mail.vacation.hint')}
      actions={
        <MenuButton label={t('mail.away.useTemplate')} icon="file-text" variant="ghost" size="sm" entries={templateMenu(templates ?? [], untilMs, draft.deputy.trim(), fill)}>
          {t('mail.away.useTemplate')}
        </MenuButton>
      }
    >
      <div class="mail-settings-row">
        <Check variant="switch" label={t('mail.vacation.on')} description={t('mail.vacation.onHint')} checked={draft.isEnabled} onChange={(isEnabled) => patch({ isEnabled })} />
      </div>
      <DateRows draft={draft} patch={patch} rangeError={rangeError} />
      <AudienceRow value={draft.audience} domain={domain} blocked={!!other} onChange={(audience) => patch({ audience })} />
      <div class="mail-settings-row">
        <TextField label={t('mail.vacation.subject')} placeholder={t('mail.vacation.subjectPlaceholder')} value={draft.subject} onValue={(subject) => patch({ subject })} />
      </div>
      <div class="mail-settings-row">
        <RichField key={editorKey} label={t('mail.vacation.message')} html={draft.html || (draft.text ? `<p>${escapeHtml(draft.text).replaceAll('\n', '<br>')}</p>` : '')} placeholder={t('mail.vacation.messagePlaceholder')} onChange={(html, text) => patch({ html: text.trim() ? html : '', text })} />
        {emptyError ? (
          <p class="mail-settings-error" role="alert">
            {emptyError}
          </p>
        ) : null}
      </div>
      <div class="mail-settings-row">
        <TextField
          type="email"
          label={t('mail.away.deputy')}
          hint={t('mail.away.deputyHint')}
          placeholder={t('mail.away.deputyPlaceholder')}
          value={draft.deputy}
          error={deputyError}
          disabled={!!other && !draft.deputy}
          onValue={(deputy) => patch({ deputy })}
        />
      </div>
      {other ? (
        <p class="mail-settings-warning" role="status">
          {t('mail.away.otherApp', { name: other })}
        </p>
      ) : null}
      {hasCalendar ? <CalendarRow draft={draft} patch={patch} /> : null}
      <div class="mail-settings-row-actions">
        <Button variant="ghost" size="sm" disabled={!touched} onClick={reset}>
          {t('mail.settings.revert')}
        </Button>
        <Button variant="primary" size="sm" disabled={!touched || !!rangeError || !!emptyError || !!deputyError} onClick={save}>
          {t('mail.settings.save')}
        </Button>
      </div>
    </SettingsGroup>
  );
}
