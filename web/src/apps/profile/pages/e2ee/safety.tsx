// Safety numbers: look someone up and compare the 60 digits (or scan each
// other's QR code) in person or on a call; if they match, nobody sits in
// between (docs/e2ee-format.md §4). Above them, everyone whose keys changed
// since this device last saw them, each with a way to check and to clear it.
import { useEffect, useState } from 'preact/hooks';
import type { SearchHit } from '@contracts/search';
import { e2eeErrorText, KeyChangeWarning } from '@kit/e2ee';
import { settle, type E2EELib, type KeyChange } from '@kit/e2ee/lib';
import { QrCode } from '@kit/e2ee/qr';
import { Icon } from '@kit/icons';
import { Picker } from '@kit/picker';
import { Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { peopleSearch, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';

/** "12345 67890 …": 12 groups of 5. */
export function digitGroups(digits: string): string[] {
  const clean = digits.replaceAll(/\D/g, '');
  const groups: string[] = [];
  for (let at = 0; at < clean.length; at += 5) groups.push(clean.slice(at, at + 5));
  return groups;
}

/** Who to show at first: ?safety=<user> (a key-change warning's "Check" link). */
function askedFor(): string | null {
  const value = new URLSearchParams(globalThis.location?.search ?? '').get('safety');
  return value?.trim() || null;
}

interface Shown {
  readonly user: string;
  readonly name: string;
}

function SafetyNumber({ lib, who, onAccepted }: Readonly<{ lib: E2EELib; who: Shown; onAccepted: () => void }>) {
  const [answer, setAnswer] = useState<{ digits: string; qr: string; changed: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setAnswer(null);
    setError(null);
    settle(() => lib.safetyNumber(who.user)).then(setAnswer, (failure: unknown) => setError(e2eeErrorText(failure)));
  }, [who.user]);

  if (error) {
    return (
      <p class="settings-error" role="alert">
        <Icon name="circle-alert" size={16} /> {error}
      </p>
    );
  }
  if (!answer) return <Skeleton lines={3} />;
  if (!answer.digits) return <p class="settings-hint">{t('keys.card.safety.notOn', { name: who.name })}</p>;
  return (
    <div class="e2ee-safety" data-user={who.user}>
      {answer.changed ? (
        <KeyChangeWarning
          user={who.user}
          name={who.name}
          hideCheck
          onDismiss={async () => {
            await lib.acceptKeyChange(who.user);
            setAnswer({ ...answer, changed: false });
            markSaved();
            onAccepted();
          }}
        />
      ) : null}
      <p class="settings-hint">{t('keys.card.safety.compare', { name: who.name })}</p>
      <div class="e2ee-safety-body">
        <p class="e2ee-safety-digits" aria-label={t('keys.card.safety.digitsLabel', { name: who.name })}>
          {digitGroups(answer.digits).map((group, at) => (
            <span key={at}>{group}</span>
          ))}
        </p>
        <QrCode text={answer.qr} label={t('keys.card.safety.qrLabel', { name: who.name })} size="9rem" />
      </div>
    </div>
  );
}

export function SafetyGroup({ lib }: Readonly<{ lib: E2EELib }>) {
  const asked = askedFor();
  const [picked, setPicked] = useState<readonly SearchHit[]>([]);
  const [shown, setShown] = useState<Shown | null>(asked ? { user: asked, name: asked } : null);
  const [changes, setChanges] = useState<readonly KeyChange[] | null>(null);
  const [notOnAird, setNotOnAird] = useState(false);

  const loadChanges = () => {
    settle(() => lib.keyChanges()).then(setChanges, () => setChanges([]));
  };
  useEffect(loadChanges, [lib]);

  const pick = (hits: readonly SearchHit[]) => {
    setPicked(hits);
    const hit = hits[0];
    const user = hit?.person?.username;
    setNotOnAird(!!hit && !user);
    setShown(user ? { user, name: hit.title || user } : null);
  };

  return (
    <>
      {changes?.length ? (
        <SettingsGroup title={t('keys.card.changes.title')} hint={t('keys.card.changes.hint')}>
          {changes.map((change) => (
            <KeyChangeWarning
              key={change.user}
              user={change.user}
              onCheck={() => {
                setShown({ user: change.user, name: change.user });
                document.getElementById('e2ee-safety')?.scrollIntoView({ block: 'center' });
              }}
              onDismiss={async () => {
                await lib.acceptKeyChange(change.user);
                markSaved();
                loadChanges();
              }}
            />
          ))}
        </SettingsGroup>
      ) : null}
      <SettingsGroup title={t('keys.card.safety.title')} hint={t('keys.card.safety.hint')}>
        <div class="settings-row" id="e2ee-safety">
          <Picker
            label={t('keys.card.safety.person')}
            providers={[peopleSearch]}
            value={picked}
            onChange={pick}
            placeholder={t('keys.card.safety.placeholder')}
            minChars={2}
          />
        </div>
        {notOnAird ? <p class="settings-hint">{t('keys.card.safety.notAird')}</p> : null}
        {shown ? (
          <SafetyNumber
            lib={lib}
            who={shown}
            onAccepted={() => {
              loadChanges();
              toast({ message: t('keys.card.safety.accepted', { name: shown.name }), tone: 'success' });
            }}
          />
        ) : null}
      </SettingsGroup>
    </>
  );
}
