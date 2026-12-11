// Creating or changing a meeting type: its name and link, length, place,
// gaps, notice, booking window, start-time step, daily cap, questions, and
// whether it is secret, needs the owner's approval, or is on.
import { useEffect, useState } from 'preact/hooks';
import type { BookingLocationKind, BookingPage, BookingType } from '@contracts/wire.generated';
import { isEngineError } from '@engine';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog } from '@kit/dialog';
import { Check, RadioGroup, Select, TextArea, TextField } from '@kit/field';
import { toast } from '@kit/toast';
import { formatDuration } from '@lib/time';
import { t } from '@shell';
import * as api from './api';
import { LOCATION_LABEL, SLUG_PATTERN } from './format';
import { Block, NumberField } from './parts';
import { type QuestionDraft, QuestionsEditor, checkQuestions, questionDrafts, questionInputs } from './QuestionsEditor';
import { putType, refreshPage } from './store';

type NoticeUnit = 'minutes' | 'hours' | 'days';

export interface TypeDraft {
  title: string;
  slug: string;
  description: string;
  duration: number;
  kind: BookingLocationKind;
  detail: string;
  bufferBefore: number;
  bufferAfter: number;
  notice: number;
  noticeUnit: NoticeUnit;
  horizon: number;
  step: number;
  dailyCap: number;
  questions: QuestionDraft[];
  secret: boolean;
  requireApproval: boolean;
  active: boolean;
}

export type TypeErrors = Partial<Record<keyof TypeDraft, string>> & { questionErrors?: Record<number, string> };

const UNIT_MINUTES: Readonly<Record<NoticeUnit, number>> = { minutes: 1, hours: 60, days: 1440 };
const QUICK_DURATIONS = [15, 30, 45, 60, 90] as const;

function noticeParts(minutes: number): { notice: number; noticeUnit: NoticeUnit } {
  if (minutes && minutes % 1440 === 0) return { notice: minutes / 1440, noticeUnit: 'days' };
  if (minutes && minutes % 60 === 0) return { notice: minutes / 60, noticeUnit: 'hours' };
  return { notice: minutes, noticeUnit: 'minutes' };
}

export function typeDraft(type: BookingType | null): TypeDraft {
  return {
    title: type?.title ?? '',
    slug: type?.slug ?? '',
    description: type?.description ?? '',
    duration: type?.durationMinutes ?? 30,
    kind: type?.location.kind ?? 'meet',
    detail: type?.location.detail ?? '',
    bufferBefore: type?.bufferBeforeMinutes ?? 0,
    bufferAfter: type?.bufferAfterMinutes ?? 0,
    ...noticeParts(type?.minNoticeMinutes ?? 240),
    horizon: type?.horizonDays ?? 60,
    step: type?.slotStepMinutes ?? 30,
    dailyCap: type?.dailyCap ?? 0,
    questions: questionDrafts(type?.questions ?? []),
    secret: type?.secret ?? false,
    requireApproval: type?.requireApproval ?? false,
    active: type?.active ?? true,
  };
}

const within = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;

/** What's wrong before sending (the server checks again). */
export function checkType(draft: TypeDraft): TypeErrors {
  const errors: TypeErrors = {};
  if (!draft.title.trim()) errors.title = t('booking.error.required');
  if (draft.slug.trim() && !SLUG_PATTERN.test(draft.slug.trim())) errors.slug = t('booking.error.slug');
  const range = (key: keyof TypeErrors, value: number, min: number, max: number) => {
    if (!within(value, min, max)) (errors as Record<string, string>)[key] = t('booking.error.range', { min, max });
  };
  range('duration', draft.duration, 5, 720);
  range('bufferBefore', draft.bufferBefore, 0, 240);
  range('bufferAfter', draft.bufferAfter, 0, 240);
  if (!within(draft.notice * UNIT_MINUTES[draft.noticeUnit], 0, 86_400)) errors.notice = t('booking.error.noticeRange');
  range('horizon', draft.horizon, 1, 365);
  range('step', draft.step, 5, 720);
  range('dailyCap', draft.dailyCap, 0, 100);
  if ((draft.kind === 'in_person' || draft.kind === 'custom') && !draft.detail.trim()) errors.detail = t('booking.error.required');
  if (draft.kind === 'phone' && draft.detail.trim() && !/^[0-9+()\-. ]{3,40}$/.test(draft.detail.trim())) errors.detail = t('booking.error.phone');
  const questionErrors = checkQuestions(draft.questions);
  if (Object.keys(questionErrors).length) errors.questionErrors = questionErrors;
  return errors;
}

export function typeInput(draft: TypeDraft): api.TypeInput {
  const detail = draft.detail.trim();
  return {
    title: draft.title.trim(),
    ...(draft.slug.trim() ? { slug: draft.slug.trim() } : {}),
    description: draft.description.trim(),
    durationMinutes: draft.duration,
    location: draft.kind === 'meet' ? { kind: 'meet' } : { kind: draft.kind, detail },
    bufferBeforeMinutes: draft.bufferBefore,
    bufferAfterMinutes: draft.bufferAfter,
    minNoticeMinutes: draft.notice * UNIT_MINUTES[draft.noticeUnit],
    horizonDays: draft.horizon,
    slotStepMinutes: draft.step,
    dailyCap: draft.dailyCap,
    questions: questionInputs(draft.questions),
    secret: draft.secret,
    requireApproval: draft.requireApproval,
    active: draft.active,
  };
}

const FIELD_OF: Readonly<Record<string, keyof TypeErrors>> = {
  title: 'title',
  slug: 'slug',
  description: 'description',
  durationMinutes: 'duration',
  bufferBeforeMinutes: 'bufferBefore',
  bufferAfterMinutes: 'bufferAfter',
  minNoticeMinutes: 'notice',
  horizonDays: 'horizon',
  slotStepMinutes: 'step',
  dailyCap: 'dailyCap',
  location: 'detail',
  'location.detail': 'detail',
  questions: 'questions',
};

/** The server's refusal as a message on the field it is about. */
export function typeProblem(error: unknown): TypeErrors | null {
  if (isEngineError(error, 'conflict') && error.message === 'slug_taken') return { slug: t('booking.error.slugTaken') };
  const field = api.fieldOf(error);
  if (!field) return null;
  const question = /^questions\[(\d+)\]/.exec(field.field);
  if (question) return { questionErrors: { [Number(question[1])]: t('booking.error.invalid') } };
  const key = FIELD_OF[field.field];
  if (!key) return null;
  let message = t('booking.error.invalid');
  if (field.problem === 'required') message = t('booking.error.required');
  else if (key === 'slug') message = t('booking.error.slug');
  return { [key]: message };
}

export function TypeDialog({ page, type, open, onClose }: Readonly<{ page: BookingPage; type: BookingType | null; open: boolean; onClose: () => void }>) {
  const [draft, setDraft] = useState<TypeDraft>(() => typeDraft(type));
  const [errors, setErrors] = useState<TypeErrors>({});
  useEffect(() => {
    if (open) {
      setDraft(typeDraft(type));
      setErrors({});
    }
  }, [open, type?.id]);
  const set = <K extends keyof TypeDraft>(key: K, value: TypeDraft[K]) => setDraft((before) => ({ ...before, [key]: value }));

  const save = async () => {
    const found = checkType(draft);
    setErrors(found);
    if (Object.keys(found).length) throw new Error('invalid');
    try {
      const input = typeInput(draft);
      const saved = type ? await api.updateType(type.id, { ...input, version: type.version }) : await api.createType(page.id, { ...input, position: (page.types.length + 1) * 10 });
      putType(saved);
      toast({ message: type ? t('booking.saved') : t('booking.type.created', { title: saved.title }), tone: 'success' });
      onClose();
    } catch (error) {
      if (isEngineError(error, 'conflict') && error.message === 'version') {
        await refreshPage(page.id);
        toast({ message: t('booking.error.changedElsewhere'), tone: 'warning' });
      } else {
        const problem = typeProblem(error);
        if (problem) setErrors(problem);
        else toast({ message: t('booking.error.saveFailed'), tone: 'error' });
      }
      throw error;
    }
  };

  let slugHint = draft.secret ? t('booking.type.slugSecret') : t('booking.type.slugEmpty');
  if (draft.slug.trim()) slugHint = t('booking.type.slugHint', { path: `${page.url}/${draft.slug.trim()}` });
  const detailLabel = {
    meet: '',
    phone: t('booking.type.phoneDetail'),
    in_person: t('booking.type.address'),
    custom: t('booking.type.customDetail'),
  }[draft.kind];
  const detailHint = {
    meet: '',
    phone: t('booking.type.phoneDetailHint'),
    in_person: t('booking.type.addressHint'),
    custom: t('booking.type.customDetailHint'),
  }[draft.kind];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={type ? t('booking.type.editTitle', { title: type.title }) : t('booking.type.newTitle')}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('booking.cancel')}
          </Button>
          <Button variant="primary" icon="check" onClick={save}>
            {type ? t('booking.save') : t('booking.type.create')}
          </Button>
        </>
      }
    >
      <div class="booking-form">
        <TextField label={t('booking.type.title')} value={draft.title} onValue={(value) => set('title', value)} error={errors.title} required maxLength={200} />
        <TextField
          label={t('booking.type.slug')}
          value={draft.slug}
          onValue={(value) => set('slug', value.toLowerCase())}
          hint={slugHint}
          error={errors.slug}
          maxLength={48}
          autoCapitalize="none"
          spellcheck={false}
        />
        <TextArea label={t('booking.type.description')} value={draft.description} onValue={(value) => set('description', value)} error={errors.description} rows={2} maxLength={2000} />

        <Block title={t('booking.type.lengthTitle')}>
          <NumberField label={t('booking.type.duration')} value={draft.duration} onValue={(value) => set('duration', value)} min={5} max={720} step={5} unit={t('booking.unit.min')} error={errors.duration} />
          <div class="flex flex-wrap gap-1" role="group" aria-label={t('booking.type.quickDurations')}>
            {QUICK_DURATIONS.map((minutes) => (
              <Chip key={minutes} size="sm" label={formatDuration(minutes)} selected={draft.duration === minutes} onClick={() => set('duration', minutes)} />
            ))}
          </div>
        </Block>

        <Block title={t('booking.type.whereTitle')}>
          <RadioGroup
            label={t('booking.type.where')}
            value={draft.kind}
            onChange={(kind) => set('kind', kind)}
            options={(['meet', 'phone', 'in_person', 'custom'] as const).map((kind) => ({
              value: kind,
              label: t(LOCATION_LABEL[kind]),
              description: t(`booking.location.${kind === 'in_person' ? 'inPerson' : kind}Hint`),
            }))}
          />
          {draft.kind === 'meet' ? null : (
            <TextField
              label={detailLabel}
              type={draft.kind === 'phone' ? 'tel' : 'text'}
              value={draft.detail}
              onValue={(value) => set('detail', value)}
              hint={detailHint}
              error={errors.detail}
              required={draft.kind !== 'phone'}
              maxLength={500}
            />
          )}
        </Block>

        <Block title={t('booking.type.whenTitle')} description={t('booking.type.whenBody')}>
          <div class="booking-grid-2">
            <NumberField label={t('booking.type.bufferBefore')} value={draft.bufferBefore} onValue={(value) => set('bufferBefore', value)} min={0} max={240} step={5} unit={t('booking.unit.min')} hint={t('booking.type.bufferBeforeHint')} error={errors.bufferBefore} />
            <NumberField label={t('booking.type.bufferAfter')} value={draft.bufferAfter} onValue={(value) => set('bufferAfter', value)} min={0} max={240} step={5} unit={t('booking.unit.min')} hint={t('booking.type.bufferAfterHint')} error={errors.bufferAfter} />
            <div class="booking-pair">
              <NumberField label={t('booking.type.notice')} value={draft.notice} onValue={(value) => set('notice', value)} min={0} max={Math.floor(86_400 / UNIT_MINUTES[draft.noticeUnit])} hint={t('booking.type.noticeHint')} error={errors.notice} class="grow" />
              <Select
                label={t('booking.type.noticeUnit')}
                hideLabel
                value={draft.noticeUnit}
                onChange={(unit) => set('noticeUnit', unit)}
                options={[
                  { value: 'minutes', label: t('booking.unit.minutes') },
                  { value: 'hours', label: t('booking.unit.hours') },
                  { value: 'days', label: t('booking.unit.days') },
                ]}
                class="booking-unit"
              />
            </div>
            <NumberField label={t('booking.type.horizon')} value={draft.horizon} onValue={(value) => set('horizon', value)} min={1} max={365} unit={t('booking.unit.days')} hint={t('booking.type.horizonHint')} error={errors.horizon} />
            <NumberField label={t('booking.type.step')} value={draft.step} onValue={(value) => set('step', value)} min={5} max={720} step={5} unit={t('booking.unit.min')} hint={t('booking.type.stepHint')} error={errors.step} />
            <NumberField label={t('booking.type.dailyCap')} value={draft.dailyCap} onValue={(value) => set('dailyCap', value)} min={0} max={100} hint={t('booking.type.dailyCapHint')} error={errors.dailyCap} />
          </div>
        </Block>

        <Block title={t('booking.question.title')} description={t('booking.question.intro')}>
          <QuestionsEditor questions={draft.questions} onQuestions={(questions) => set('questions', questions)} errors={errors.questionErrors ?? {}} />
        </Block>

        <Block title={t('booking.type.accessTitle')}>
          <Check variant="switch" label={t('booking.type.secretLabel')} description={t('booking.type.secretHint')} checked={draft.secret} onChange={(value) => set('secret', value)} />
          <Check variant="switch" label={t('booking.type.approvalLabel')} description={t('booking.type.approvalHint')} checked={draft.requireApproval} onChange={(value) => set('requireApproval', value)} />
          <Check variant="switch" label={t('booking.type.activeLabel')} description={t('booking.type.activeHint')} checked={draft.active} onChange={(value) => set('active', value)} />
        </Block>
      </div>
    </Dialog>
  );
}
