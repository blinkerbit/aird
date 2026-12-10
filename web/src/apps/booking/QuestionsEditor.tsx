// Questions guests answer when they book (up to 10): short text, long text,
// a phone number, or one choice from a list.
import type { BookingQuestion } from '@contracts/wire.generated';
import { Button, IconButton } from '@kit/button';
import { Check, Select, TextArea, TextField } from '@kit/field';
import { t } from '@shell';
import type { QuestionInput } from './api';

export const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 20;

export interface QuestionDraft {
  /** Stable across edits, for rendering. */
  readonly key: string;
  /** Kept so answers to existing questions stay matched. */
  readonly id?: string;
  label: string;
  kind: BookingQuestion['kind'];
  required: boolean;
  /** Choices, one per line. */
  options: string;
}

let next = 0;
const newKey = () => `q${++next}`;

export function questionDrafts(questions: readonly BookingQuestion[]): QuestionDraft[] {
  return questions.map((question) => ({
    key: newKey(),
    id: question.id,
    label: question.label,
    kind: question.kind,
    required: question.required,
    options: (question.options ?? []).join('\n'),
  }));
}

export function optionList(text: string): string[] {
  return [...new Set(text.split('\n').map((line) => line.trim()).filter(Boolean))];
}

export function questionInputs(drafts: readonly QuestionDraft[]): QuestionInput[] {
  return drafts.map((draft) => ({
    ...(draft.id ? { id: draft.id } : {}),
    label: draft.label.trim(),
    kind: draft.kind,
    required: draft.required,
    ...(draft.kind === 'choice' ? { options: optionList(draft.options) } : {}),
  }));
}

/** Problems by question index. */
export function checkQuestions(drafts: readonly QuestionDraft[]): Record<number, string> {
  const errors: Record<number, string> = {};
  drafts.forEach((draft, index) => {
    const label = draft.label.trim();
    if (!label) errors[index] = t('booking.question.needsLabel');
    else if (label.length > 200) errors[index] = t('booking.error.tooLong', { max: 200 });
    else if (draft.kind === 'choice') {
      const options = optionList(draft.options);
      if (!options.length) errors[index] = t('booking.question.needsOptions');
      else if (options.length > MAX_OPTIONS) errors[index] = t('booking.question.tooManyOptions', { max: MAX_OPTIONS });
      else if (options.some((option) => option.length > 100)) errors[index] = t('booking.error.tooLong', { max: 100 });
    }
  });
  return errors;
}

export function QuestionsEditor({ questions, onQuestions, errors }: Readonly<{ questions: readonly QuestionDraft[]; onQuestions: (questions: QuestionDraft[]) => void; errors: Readonly<Record<number, string>> }>) {
  const change = (index: number, patch: Partial<QuestionDraft>) => onQuestions(questions.map((question, at) => (at === index ? { ...question, ...patch } : question)));
  const move = (index: number, by: -1 | 1) => {
    const list = [...questions];
    const [moved] = list.splice(index, 1);
    if (moved) list.splice(index + by, 0, moved);
    onQuestions(list);
  };
  const kinds = [
    { value: 'text', label: t('booking.question.kind.text') },
    { value: 'textarea', label: t('booking.question.kind.textarea') },
    { value: 'phone', label: t('booking.question.kind.phone') },
    { value: 'choice', label: t('booking.question.kind.choice') },
  ] as const;

  return (
    <div class="booking-questions">
      <p class="text-sm text-fg-muted">{t('booking.question.always')}</p>
      {questions.length ? (
        <ol class="booking-question-list">
          {questions.map((question, index) => {
            const number = index + 1;
            return (
              <li key={question.key} class="booking-question" aria-label={t('booking.question.number', { number })}>
                <div class="booking-question-fields">
                  <TextField
                    label={t('booking.question.label', { number })}
                    value={question.label}
                    onValue={(label) => change(index, { label })}
                    error={errors[index] ?? null}
                    maxLength={200}
                  />
                  <div class="booking-pair">
                    <Select label={t('booking.question.kind')} value={question.kind} onChange={(kind) => change(index, { kind })} options={kinds} size="sm" />
                    <Check label={t('booking.question.required')} checked={question.required} onChange={(required) => change(index, { required })} size="sm" class="mt-6" />
                  </div>
                  {question.kind === 'choice' ? (
                    <TextArea label={t('booking.question.options')} hint={t('booking.question.optionsHint')} value={question.options} onValue={(options) => change(index, { options })} rows={3} />
                  ) : null}
                </div>
                <div class="booking-question-tools">
                  <IconButton icon="chevron-up" label={t('booking.question.up', { number })} size="xs" variant="ghost" disabled={index === 0} onClick={() => move(index, -1)} />
                  <IconButton icon="chevron-down" label={t('booking.question.down', { number })} size="xs" variant="ghost" disabled={index === questions.length - 1} onClick={() => move(index, 1)} />
                  <IconButton icon="trash" label={t('booking.question.remove', { number })} size="xs" variant="ghost" onClick={() => onQuestions(questions.filter((_, at) => at !== index))} />
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
      <Button
        size="sm"
        icon="plus"
        disabled={questions.length >= MAX_QUESTIONS}
        onClick={() => onQuestions([...questions, { key: newKey(), label: '', kind: 'text', required: false, options: '' }])}
      >
        {questions.length >= MAX_QUESTIONS ? t('booking.question.full', { max: MAX_QUESTIONS }) : t('booking.question.add')}
      </Button>
    </div>
  );
}
