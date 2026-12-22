// Profile → Tags: the automatic tags Aird puts on things by itself
// (aird/next/tags/auto.py). Each one with what it means, how many things have
// it and a switch: off takes it off everything (with Undo) and stops it; on
// puts it back on past things too. "Hide automatic tags" keeps the ✦ chips off
// items (they still work in Tags and search). Names are the Tags section's
// fixed keys, translated (tags.auto.name.<key>).
import { useEffect, useState } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Check } from '@kit/field';
import { ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { navigate, t, useSetting } from '@shell';
import { markSaved, saveSetting, SettingsGroup } from '@shell/parts/settings';
import { problem } from './common';

export const HIDE_KEY = 'tags.auto.hide';

export interface AutoRule {
  readonly key: string;
  readonly on: boolean;
  readonly adminOff: boolean;
  readonly count: number;
  readonly color: TagColor;
  readonly history: boolean;
  readonly computed: boolean;
}

const http = () => getEngine().http;
const loadRules = () => http().get<{ readonly rules: readonly AutoRule[]; readonly hidden: boolean }>('/api/next/tags/auto');
const switchRule = (key: string, on: boolean) => http().put<AutoRule>(`/api/next/tags/auto/${key}`, { on });

function RuleRow({ rule, busy, onSwitch }: Readonly<{ rule: AutoRule; busy: boolean; onSwitch: (on: boolean) => void }>) {
  const name = t(`tags.auto.name.${rule.key}`);
  let note = t(`tags.auto.about.${rule.key}`);
  if (rule.adminOff) note = `${note} ${t('profile.autoTags.adminOff')}`;
  else if (rule.on) note = `${note} ${t('profile.autoTags.count', { count: rule.count })}`;
  return (
    <li class="settings-item">
      <div class="settings-item-main">
        <Check variant="switch" label={name} description={note} checked={rule.on} disabled={busy || rule.adminOff} onChange={onSwitch} />
      </div>
    </li>
  );
}

export function TagsPage() {
  const [rules, setRules] = useState<readonly AutoRule[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [hidden] = useSetting<boolean>(HIDE_KEY);

  const load = () => {
    setFailed(false);
    loadRules().then((reply) => setRules(reply.rules), () => setFailed(true));
  };
  useEffect(load, []);

  const flip = async (rule: AutoRule, on: boolean, undo = true) => {
    setBusy(rule.key);
    try {
      const next = await switchRule(rule.key, on);
      setRules((list) => (list ?? []).map((item) => (item.key === rule.key ? next : item)));
      markSaved();
      const name = t(`tags.auto.name.${rule.key}`);
      if (!on && undo) toast({ message: t('profile.autoTags.turnedOff', { name }), undo: () => void flip(rule, true, false) });
      else if (on) toast({ message: t('profile.autoTags.turnedOn', { name }), tone: 'success' });
    } catch (failure) {
      toast({ message: problem(failure), tone: 'error' });
    } finally {
      setBusy(null);
    }
  };

  if (failed) return <ErrorState title={t('profile.autoTags.loadFailed')} onRetry={load} />;
  if (!rules) return <Skeleton lines={8} />;
  return (
    <SettingsGroup title={t('profile.autoTags.title')} hint={t('profile.autoTags.hint')}>
        <div class="settings-row">
          <Check variant="switch" label={t('profile.autoTags.hide')} description={t('profile.autoTags.hideHint')} checked={hidden === true} onChange={(on) => void saveSetting(HIDE_KEY, on)} />
        </div>
        <ul class="settings-list">
          {rules.map((rule) => (
            <RuleRow key={rule.key} rule={rule} busy={busy === rule.key} onSwitch={(on) => void flip(rule, on)} />
          ))}
        </ul>
        <Button size="sm" variant="ghost" icon="tags" iconRight="chevron-right" class="self-start" onClick={() => navigate('/tags')}>
          {t('profile.autoTags.open')}
        </Button>
    </SettingsGroup>
  );
}
