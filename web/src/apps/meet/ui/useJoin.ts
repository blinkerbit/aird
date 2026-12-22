// The Join button's work and what went wrong, for the notice under it.
import { useState } from 'preact/hooks';
import type { Meeting } from '../data/api';
import type { JoinProblem } from '../data/join';
import { joinMeet, joinProblem } from '../data/join';

export interface JoinState {
  /** Resolves once the call is up; rejects (so the button shows a cross) when it isn't. */
  readonly join: () => Promise<void>;
  readonly problem: JoinProblem | null;
  readonly dismiss: () => void;
}

/** `onStale` runs when the answer shows the meeting changed (ended, deleted, access taken away). */
export function useJoin(meeting: (Pick<Meeting, 'id'> & Partial<Pick<Meeting, 'e2e' | 'joinPath'>>) | null, title: string, me: string, onStale?: () => void): JoinState {
  const [problem, setProblem] = useState<JoinProblem | null>(null);
  const join = async () => {
    if (!meeting) return;
    setProblem(null);
    try {
      await joinMeet(meeting, title, me);
    } catch (error) {
      const found = joinProblem(error);
      if (found === 'other') console.error('Meet: joining failed', error);
      setProblem(found);
      if (found === 'ended' || found === 'gone' || found === 'forbidden') onStale?.();
      throw error;
    }
  };
  return { join, problem, dismiss: () => setProblem(null) };
}
