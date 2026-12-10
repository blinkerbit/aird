// Small hooks the GitLab screens share.
import { useEffect, useState } from 'preact/hooks';

/** Now, updated every `everyMs`, so "5 minutes ago" stays true. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
