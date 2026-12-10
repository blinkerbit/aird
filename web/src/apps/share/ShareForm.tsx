// The settings of a share, as one form for making a share and for changing
// one: who can open the link, who may change its files, when it stops
// working, live folders, and file patterns.
import type { SearchHit } from '@contracts/search';
import { DateField, TimeField } from '@kit/datetime';
import { Check, RadioGroup, Select, TextArea } from '@kit/field';
import { Picker } from '@kit/picker';
import type { PlainDate, PlainTime } from '@lib/time';
import { plainDate } from '@lib/time';
import { t } from '@shell';
import type { Access, Share, ShareSettings } from './model';
import { accessOf, DEFAULT_EXPIRY_DAYS, EXPIRY_DAYS, expiresAt, expiryIn, parsePatterns } from './model';
import { accountSearch, MIN_SEARCH, personHit, usernamesOf } from './people';

export type ExpiryChoice = 'never' | 'date' | `${number}`;

export interface FormState {
  readonly access: Access;
  readonly viewers: readonly SearchHit[];
  readonly editors: readonly SearchHit[];
  readonly live: boolean;
  readonly expiry: ExpiryChoice;
  readonly date: PlainDate | null;
  readonly time: PlainTime | null;
  readonly allow: string;
  readonly avoid: string;
}

export function newForm(): FormState {
  return { access: 'code', viewers: [], editors: [], live: false, expiry: `${DEFAULT_EXPIRY_DAYS}`, date: null, time: null, allow: '', avoid: '' };
}

function localParts(ms: number): { date: PlainDate; time: PlainTime } {
  const at = new Date(ms);
  return { date: plainDate(at.getFullYear(), at.getMonth() + 1, at.getDate()), time: { hour: at.getHours(), minute: at.getMinutes() } };
}

/** The form for an existing share. */
export function formOf(share: Share): FormState {
  const at = expiresAt(share);
  const parts = at === null ? null : localParts(at);
  return {
    access: accessOf(share),
    viewers: share.viewers.map((name) => personHit(name)),
    editors: share.editors.map((name) => personHit(name)),
    live: share.kind === 'dynamic',
    expiry: at === null ? 'never' : 'date',
    date: parts?.date ?? null,
    time: parts?.time ?? null,
    allow: share.allow.join('\n'),
    avoid: share.avoid.join('\n'),
  };
}

/** When the link stops working ('' for never); null while a chosen date is incomplete. */
export function expiryOf(form: FormState, now = Date.now()): string | null {
  if (form.expiry === 'never') return '';
  if (form.expiry !== 'date') return expiryIn(Number(form.expiry), now);
  if (!form.date) return null;
  const time = form.time ?? { hour: 23, minute: 59 };
  return new Date(form.date.year, form.date.month - 1, form.date.day, time.hour, time.minute).toISOString();
}

export function settingsOf(form: FormState, now = Date.now()): ShareSettings {
  return {
    access: form.access,
    viewers: form.access === 'anyone' ? [] : usernamesOf(form.viewers),
    editors: form.access === 'anyone' ? [] : usernamesOf(form.editors),
    kind: form.live ? 'dynamic' : 'static',
    expires: expiryOf(form, now) ?? '',
    allow: parsePatterns(form.allow),
    avoid: parsePatterns(form.avoid),
  };
}

export interface ShareFormProps {
  readonly form: FormState;
  readonly onChange: (form: FormState) => void;
  /** Live folders can be chosen (everything shared is a folder). */
  readonly canBeLive: boolean;
  /** A tag share: no live switch. */
  readonly tag?: boolean;
  /** Only the parts an editor may see are shown elsewhere; this is the owner's form. */
  readonly problem?: string | null;
}

export function ShareForm({ form, onChange, canBeLive, tag = false, problem }: Readonly<ShareFormProps>) {
  const set = (patch: Partial<FormState>) => onChange({ ...form, ...patch });
  const expiryChoices = [
    ...EXPIRY_DAYS.filter((days) => days > 0).map((days) => ({ value: `${days}` as ExpiryChoice, label: t('share.expiry.inDays', { count: days }) })),
    { value: 'never' as ExpiryChoice, label: t('share.expiry.neverChoice') },
    { value: 'date' as ExpiryChoice, label: t('share.expiry.dateChoice') },
  ];
  return (
    <div class="share-form">
      <RadioGroup<Access>
        label={t('share.form.access')}
        value={form.access}
        onChange={(access) => set({ access })}
        options={[
          { value: 'anyone', label: t('share.access.anyone'), description: t('share.access.anyoneHint') },
          { value: 'code', label: t('share.access.code'), description: t('share.access.codeHint') },
          { value: 'people', label: t('share.access.people'), description: t('share.access.peopleHint') },
        ]}
      />
      {form.access === 'anyone' ? null : (
        <div class="share-form-people">
          <Picker
            label={form.access === 'code' ? t('share.form.viewersNoCode') : t('share.form.viewers')}
            providers={[accountSearch]}
            multiple
            minChars={MIN_SEARCH}
            value={form.viewers}
            onChange={(viewers) => set({ viewers })}
            placeholder={t('share.form.peoplePlaceholder')}
          />
          <Picker
            label={t('share.form.editors')}
            hint={t('share.form.editorsHint')}
            providers={[accountSearch]}
            multiple
            minChars={MIN_SEARCH}
            value={form.editors}
            onChange={(editors) => set({ editors })}
            placeholder={t('share.form.peoplePlaceholder')}
          />
        </div>
      )}
      {problem ? (
        <p class="share-form-problem" role="alert">
          {problem}
        </p>
      ) : null}
      <div class="share-form-expiry">
        <Select<ExpiryChoice> label={t('share.form.expiry')} value={form.expiry} options={expiryChoices} onChange={(expiry) => set({ expiry })} />
        {form.expiry === 'date' ? (
          <div class="share-form-when">
            <DateField label={t('share.form.expiryDate')} value={form.date} onValue={(date) => set({ date })} required />
            <TimeField label={t('share.form.expiryTime')} value={form.time} onValue={(time) => set({ time })} />
          </div>
        ) : null}
      </div>
      {tag ? null : (
        <Check
          variant="switch"
          label={t('share.form.live')}
          description={canBeLive ? t('share.form.liveHint') : t('share.form.liveFoldersOnly')}
          checked={form.live}
          disabled={!canBeLive && !form.live}
          onChange={(live) => set({ live })}
        />
      )}
      <details class="share-form-more">
        <summary>{t('share.form.more')}</summary>
        <TextArea label={t('share.form.allow')} hint={t('share.form.patternsHint')} value={form.allow} onValue={(allow) => set({ allow })} maxRows={6} />
        <TextArea label={t('share.form.avoid')} hint={t('share.form.patternsHint')} value={form.avoid} onValue={(avoid) => set({ avoid })} maxRows={6} />
      </details>
    </div>
  );
}
