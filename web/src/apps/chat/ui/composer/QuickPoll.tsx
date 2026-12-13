// A short poll from the composer: a question and at least two choices.
// Creating it posts the poll into the open chat.
import type { JSX } from 'preact';
import { useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { Dialog, openDialog, type DialogSlot } from '@kit/dialog';
import { TextField } from '@kit/field';
import { t } from '@lib/i18n';

export const MAX_CHOICES = 8;

export interface PollDraft {
  readonly question: string;
  readonly options: readonly string[];
}

/** Why this draft cannot be a poll, or null when it can. */
export function pollDraftError(question: string, options: readonly string[]): string | null {
  if (!question.trim()) return t('chat.composer.pollNeedQuestion');
  const labels = options.map((option) => option.trim()).filter(Boolean);
  const seen = new Set<string>();
  for (const label of labels) {
    const key = label.toLocaleLowerCase();
    if (seen.has(key)) return t('chat.composer.pollNeed');
    seen.add(key);
  }
  return labels.length < 2 ? t('chat.composer.pollNeed') : null;
}

export function askQuickPoll(): Promise<PollDraft | null> {
  return openDialog((slot) => <QuickPollDialog slot={slot} />);
}

function QuickPollDialog({ slot }: Readonly<{ slot: DialogSlot<PollDraft> }>): JSX.Element {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState<readonly string[]>(['', '']);
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    const problem = pollDraftError(question, options);
    if (problem) {
      setError(problem);
      return;
    }
    slot.done({
      question: question.trim(),
      options: options.map((option) => option.trim()).filter(Boolean),
    });
  };

  return (
    <Dialog
      open={slot.open}
      onClose={() => slot.done(null)}
      onClosed={slot.closed}
      title={t('chat.composer.quickPoll')}
      size="sm"
      dismissable={!question && options.every((option) => !option)}
      initialFocus="input"
      footer={
        <>
          <Button variant="ghost" onClick={() => slot.done(null)}>
            {t('core.action.cancel')}
          </Button>
          <Button variant="primary" icon="vote" onClick={submit}>
            {t('chat.composer.create')}
          </Button>
        </>
      }
    >
      <form
        class="chat-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextField label={t('chat.composer.pollQuestion')} value={question} onValue={setQuestion} required maxLength={200} />
        {options.map((option, index) => (
          <TextField
            key={index}
            label={t('chat.composer.pollOption', { n: index + 1 })}
            value={option}
            onValue={(value) => setOptions(options.map((current, at) => (at === index ? value : current)))}
            maxLength={120}
          />
        ))}
        {options.length < MAX_CHOICES ? (
          <IconButton icon="plus" label={t('chat.composer.addChoice')} variant="ghost" size="sm" onClick={() => setOptions([...options, ''])} />
        ) : null}
        {error ? (
          <p class="text-sm text-fg-error" role="alert">
            {error}
          </p>
        ) : null}
        {/* Enter submits a form with several fields only when it has a submit button. */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
