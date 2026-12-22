// The Join notice for an end-to-end meeting this device has no key for: the
// organiser is pointed to "Copy link with call key"; everyone else gets the
// notice as before, and other problems never mention it.
import { render, screen } from '@testing-library/preact';
import { afterEach, describe, expect, it } from 'vitest';
import { JoinNotice } from './bits';

const POINTER = "You organise this meeting: on a device that has your keys, use “Copy link with call key” on the meeting's page and send that link to people who can't join, in an end-to-end chat.";

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the Join notice', () => {
  it('points the organiser to the link with the call key', () => {
    render(<JoinNotice problem="e2ee-no-key" onRetry={() => undefined} onDismiss={() => undefined} organiser />);
    expect(screen.getByText('This call is end-to-end encrypted')).toBeTruthy();
    expect(screen.getByText(POINTER)).toBeTruthy();
  });

  it('also for an out-of-date call key', () => {
    render(<JoinNotice problem="e2ee-old-link" onRetry={() => undefined} onDismiss={() => undefined} organiser />);
    expect(screen.getByText(POINTER)).toBeTruthy();
  });

  it('says nothing more to others, or for other problems', () => {
    render(<JoinNotice problem="e2ee-no-key" onRetry={() => undefined} onDismiss={() => undefined} />);
    expect(screen.queryByText(POINTER)).toBeNull();
    document.body.innerHTML = '';
    render(<JoinNotice problem="ended" onRetry={() => undefined} onDismiss={() => undefined} organiser />);
    expect(screen.queryByText(POINTER)).toBeNull();
  });
});
