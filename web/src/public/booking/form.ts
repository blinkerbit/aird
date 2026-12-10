// The guest's details, checked as the server checks them, so mistakes show
// before sending (the server checks again).
import type { BookingPublicType, BookingQuestion, BookingRequest } from '@contracts/wire.generated';

export interface GuestDetails {
  name: string;
  email: string;
  phone: string;
  /** Question id → answer. */
  answers: Record<string, string>;
  /** The hidden field: people never see it, so it stays empty; bots fill it. */
  website: string;
}

/** Problems by field ('name', 'email', 'phone', 'answers.<id>'), as message names under public-booking.form. */
export type DetailProblems = Record<string, 'required' | 'tooLong' | 'email' | 'phone' | 'choice'>;

const MAX_NAME = 100;
const MAX_EMAIL = 254;
const MAX_ANSWER: Readonly<Record<BookingQuestion['kind'], number>> = { text: 300, textarea: 2000, phone: 40, choice: 100 };
const LOCAL_PART = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}$/;
const PHONE = /^[\d+()\-. ]{3,40}$/;

function isLabel(label: string): boolean {
  if (!label || label.length > 63) return false;
  const alnum = (char: string) => /^[a-z\d]$/i.test(char);
  if (!alnum(label[0] ?? '') || !alnum(label[label.length - 1] ?? '')) return false;
  return [...label].every((char) => char === '-' || alnum(char));
}

/** An address the server accepts: ASCII, local@domain.tld. */
export function isEmail(text: string): boolean {
  if (text.length > MAX_EMAIL) return false;
  const at = text.lastIndexOf('@');
  if (at < 1) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (!LOCAL_PART.test(local)) return false;
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  return labels.length >= 2 && labels.every(isLabel);
}

export function isPhone(text: string): boolean {
  return PHONE.test(text);
}

function checkAnswer(question: BookingQuestion, value: string): DetailProblems[string] | null {
  if (!value) return question.required ? 'required' : null;
  if (value.length > MAX_ANSWER[question.kind]) return 'tooLong';
  if (question.kind === 'phone' && !isPhone(value)) return 'phone';
  const options: readonly string[] = question.options ?? [];
  if (question.kind === 'choice' && !options.includes(value)) return 'choice';
  return null;
}

export function checkDetails(details: GuestDetails, type: Pick<BookingPublicType, 'questions' | 'asksPhone'>): DetailProblems {
  const problems: DetailProblems = {};
  const name = details.name.trim();
  if (!name) problems.name = 'required';
  else if (name.length > MAX_NAME) problems.name = 'tooLong';
  const email = details.email.trim();
  if (!email) problems.email = 'required';
  else if (!isEmail(email)) problems.email = 'email';
  if (type.asksPhone) {
    const phone = details.phone.trim();
    if (!phone) problems.phone = 'required';
    else if (!isPhone(phone)) problems.phone = 'phone';
  }
  for (const question of type.questions) {
    const problem = checkAnswer(question, (details.answers[question.id] ?? '').trim());
    if (problem) problems[`answers.${question.id}`] = problem;
  }
  return problems;
}

/** What is sent to book `start` (a UTC instant) for a guest in `timeZone`. */
export function bookingRequest(details: GuestDetails, type: Pick<BookingPublicType, 'questions' | 'asksPhone'>, start: string, timeZone: string): BookingRequest {
  const answers: Record<string, string> = {};
  for (const question of type.questions) {
    const value = (details.answers[question.id] ?? '').trim();
    if (value) answers[question.id] = value;
  }
  return {
    start,
    name: details.name.trim(),
    email: details.email.trim(),
    timeZone,
    ...(type.asksPhone ? { phone: details.phone.trim() } : {}),
    ...(Object.keys(answers).length ? { answers } : {}),
    // Sent as typed: a person never sees it, so anything here means a bot.
    website: details.website,
  };
}

/** The field a server refusal is about ("email: not a valid email address" → email). */
export function problemField(message: string): string | null {
  const at = message.indexOf(':');
  return at > 0 ? message.slice(0, at) : null;
}
