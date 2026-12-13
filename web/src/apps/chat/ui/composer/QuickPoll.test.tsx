import { describe, expect, it } from 'vitest';
import { pollDraftError } from './QuickPoll';

describe('quick poll', () => {
  it('needs a question and two different choices', () => {
    expect(pollDraftError('', ['Yes', 'No'])).toBeTruthy();
    expect(pollDraftError('Lunch?', ['Yes'])).toBeTruthy();
    expect(pollDraftError('Lunch?', ['Yes', ' yes '])).toBeTruthy();
    expect(pollDraftError('Lunch?', ['Yes', '', 'No'])).toBeNull();
  });
});
