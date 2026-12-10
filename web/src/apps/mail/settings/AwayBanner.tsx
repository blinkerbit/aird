// "You're out of office" above the mail while an absence is under way (the
// server's reply, or the app's own rules for it), with Edit and Turn off.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Icon } from '@kit/icons';
import { toast } from '@kit/toast';
import { formatInstant } from '@lib/time';
import { navigate, t, useMe, useSetting } from '@shell';
import { AWAY_SETTING, awayNow, domainOf, MAX_TIMER_MS, nextChange, type AwayPlans } from './away-state';
import { useVacation } from './vacation-data';

/** Re-renders when the answer can next change by the clock. */
function useClock(next: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(next - Date.now(), 0) + 500, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [next]);
  return now;
}

export function AwayBanner({ account }: Readonly<{ account: string }>) {
  const me = useMe();
  const { record } = useVacation(account);
  const [plans] = useSetting<AwayPlans | null>(AWAY_SETTING);
  const plan = plans?.[account];
  const now = useClock(nextChange(record, plan, Date.now()));
  const away = awayNow(record, plan, now);
  if (!away) return null;

  const until = away.until ? Date.parse(away.until) : NaN;
  const text = Number.isFinite(until) ? t('mail.away.bannerUntil', { date: formatInstant(until, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) }) : t('mail.away.banner');

  const turnOff = async () => {
    try {
      const { turnOffAway } = await import('./away');
      const undo = await turnOffAway(account, record?.id ?? 'singleton', record, plan, domainOf(me?.mail.primary));
      toast({ message: t('mail.away.turnedOff'), tone: 'success', undo });
    } catch (error) {
      toast({ message: t('mail.away.turnOffFailed'), tone: 'error' });
      throw error;
    }
  };

  return (
    <div class="mail-banner mail-banner-info mail-away-banner" role="status">
      <Icon name="calendar-clock" size={16} />
      <span class="mail-banner-text">{text}</span>
      <Button variant="ghost" size="sm" onClick={() => navigate('/mail/settings/vacation')}>
        {t('mail.away.edit')}
      </Button>
      <Button variant="secondary" size="sm" onClick={turnOff}>
        {t('mail.away.turnOff')}
      </Button>
    </div>
  );
}
