// The short form after picking a time: name, email, a phone number when the
// host calls, the host's questions, and the privacy note. A hidden field that
// people never see stays empty; bots fill it and are turned away.
import { useId, useRef, useState } from 'preact/hooks';
import type { BookingGuestView, BookingPublicType, BookingQuestion } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { RadioGroup, Select, TextArea, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import * as api from './api';
import { explain } from './errors';
import { bookingRequest, checkDetails, type DetailProblems, type GuestDetails } from './form';
import { whenText } from './format';

const PROBLEM_KEY = {
  required: 'public-booking.form.required',
  tooLong: 'public-booking.form.tooLong',
  email: 'public-booking.form.email',
  phone: 'public-booking.form.phone',
  choice: 'public-booking.form.choice',
} as const;

type FieldProblem = DetailProblems[string] | 'invalid';

export interface DetailsFormProps {
  info: BookingPublicType;
  page: string;
  type: string;
  start: string;
  end: string;
  zone: string;
  onBack: () => void;
  onBooked: (view: BookingGuestView) => void;
  /** The time went meanwhile: back to the times, with this message. */
  onTaken: (message: string) => void;
}

function Question({ question, value, onValue, problem }: Readonly<{ question: BookingQuestion; value: string; onValue: (value: string) => void; problem: string | null }>) {
  const label = question.required ? question.label : t('public-booking.form.optional', { label: question.label });
  if (question.kind === 'textarea') return <TextArea label={label} value={value} onValue={onValue} error={problem} required={question.required} maxLength={2000} rows={3} />;
  if (question.kind !== 'choice') {
    const phone = question.kind === 'phone';
    return (
      <TextField label={label} type={phone ? 'tel' : 'text'} autoComplete={phone ? 'tel' : 'off'} value={value} onValue={onValue} error={problem} required={question.required} maxLength={phone ? 40 : 300} />
    );
  }
  const options = (question.options ?? []).map((option) => ({ value: option, label: option }));
  if (options.length > 6) {
    return <Select label={label} value={value} onChange={onValue} options={[{ value: '', label: t('public-booking.form.choose') }, ...options]} error={problem} />;
  }
  return (
    <div class="bk-choice">
      <RadioGroup label={label} value={value} onChange={onValue} options={options} />
      {problem ? (
        <p class="kit-field-error" role="alert">
          <Icon name="circle-alert" size={14} />
          <span>{problem}</span>
        </p>
      ) : null}
    </div>
  );
}

export function DetailsForm({ info, page, type, start, end, zone, onBack, onBooked, onTaken }: Readonly<DetailsFormProps>) {
  const honeypotId = useId();
  const form = useRef<HTMLFormElement>(null);
  const [details, setDetails] = useState<GuestDetails>({ name: '', email: '', phone: '', answers: {}, website: '' });
  const [problems, setProblems] = useState<Record<string, FieldProblem>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const set = (patch: Partial<GuestDetails>) => setDetails((before) => ({ ...before, ...patch }));
  const message = (field: string) => {
    const problem = problems[field];
    if (!problem) return null;
    return problem === 'invalid' ? t('public-booking.form.invalid') : t(PROBLEM_KEY[problem]);
  };

  const submit = async () => {
    setFailure(null);
    const found = checkDetails(details, info);
    setProblems(found);
    if (Object.keys(found).length) {
      // Take the person to the first thing to fix.
      requestAnimationFrame(() => form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      throw new Error('invalid');
    }
    try {
      onBooked(await api.book(page, type, bookingRequest(details, info, start, zone)));
    } catch (error) {
      const problem = explain(error, info.host.name);
      if (problem.kind === 'taken') onTaken(problem.message);
      else if (problem.kind === 'field' && problem.field && ['name', 'email', 'phone'].includes(problem.field)) setProblems({ [problem.field]: 'invalid' });
      else if (problem.kind === 'field' && problem.field?.startsWith('answers.')) setProblems({ [problem.field]: 'invalid' });
      else setFailure(problem.message);
      throw error;
    }
  };

  return (
    <form
      ref={form}
      class="bk-form"
      noValidate
      aria-labelledby="bk-form-title"
      onSubmit={(event) => {
        // The submit button's own click does the work (and shows its progress).
        event.preventDefault();
      }}
    >
      <div class="bk-chosen">
        <div>
          <h2 id="bk-form-title" class="bk-step-title" tabIndex={-1}>
            {t('public-booking.form.title')}
          </h2>
          <p class="bk-chosen-when">
            <Icon name="calendar-clock" size={16} />
            <span>{whenText(start, end, zone)}</span>
          </p>
        </div>
        <Button size="sm" variant="ghost" icon="arrow-left" onClick={onBack}>
          {t('public-booking.form.change')}
        </Button>
      </div>
      <TextField label={t('public-booking.form.name')} autoComplete="name" value={details.name} onValue={(name) => set({ name })} error={message('name')} required maxLength={100} />
      <TextField
        label={t('public-booking.form.emailLabel')}
        type="email"
        autoComplete="email"
        inputMode="email"
        value={details.email}
        onValue={(email) => set({ email })}
        error={message('email')}
        hint={info.requireEmailConfirmation ? t('public-booking.form.emailConfirmHint') : t('public-booking.form.emailHint')}
        required
        maxLength={254}
        spellcheck={false}
      />
      {info.asksPhone ? (
        <TextField
          label={t('public-booking.form.phoneLabel')}
          type="tel"
          autoComplete="tel"
          value={details.phone}
          onValue={(phone) => set({ phone })}
          error={message('phone')}
          hint={t('public-booking.form.phoneHint', { host: info.host.name })}
          required
          maxLength={40}
        />
      ) : null}
      {info.questions.map((question) => (
        <Question
          key={question.id}
          question={question}
          value={details.answers[question.id] ?? ''}
          onValue={(value) => set({ answers: { ...details.answers, [question.id]: value } })}
          problem={message(`answers.${question.id}`)}
        />
      ))}
      <div class="bk-hp" aria-hidden="true">
        <label for={honeypotId}>{t('public-booking.form.website')}</label>
        <input id={honeypotId} name="website" type="text" tabIndex={-1} autoComplete="off" value={details.website} onInput={(event) => set({ website: event.currentTarget.value })} />
      </div>
      <p class="bk-privacy">
        <Icon name="shield" size={16} />
        <span>{info.privacy.text}</span>
      </p>
      {failure ? (
        <p class="bk-message bk-message-error" role="alert">
          <Icon name="circle-alert" size={18} />
          <span>{failure}</span>
        </p>
      ) : null}
      <Button type="submit" variant="primary" size="lg" icon="check" block onClick={submit}>
        {info.requireApproval ? t('public-booking.form.request') : t('public-booking.form.book')}
      </Button>
    </form>
  );
}
