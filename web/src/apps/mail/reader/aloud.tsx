// The read-aloud bar: shown while a message is being read, with pause and
// resume, stop, the speed and the voice. A new speed or voice carries on from
// the word reached.
import { IconButton } from '@kit/button';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { getSetting, setSetting, t } from '@shell';
import { pauseReading, restartReading, resumeReading, SPEEDS, speaking, stopReading, voices } from './tools';

function speedEntries(): MenuEntry[] {
  const now = getSetting<number>('mail.read_rate') || 1;
  return SPEEDS.map((speed) => ({
    id: `speed-${speed}`,
    label: t('mail.aloud.speedValue', { speed: speed.toLocaleString() }),
    checked: speed === now,
    run: () => {
      void setSetting('mail.read_rate', speed);
      restartReading();
    },
  }));
}

function voiceEntries(): MenuEntry[] {
  const now = getSetting<string>('mail.read_voice') ?? '';
  const list = voices();
  const pick = (uri: string) => () => {
    void setSetting('mail.read_voice', uri);
    restartReading();
  };
  return [
    { id: 'voice-default', label: t('mail.aloud.voiceDefault'), checked: !now, run: pick('') },
    ...(list.length ? [{ kind: 'separator' as const }] : []),
    ...list.slice(0, 60).map((voice) => ({ id: `voice-${voice.voiceURI}`, label: voice.name, hint: voice.lang, checked: voice.voiceURI === now, run: pick(voice.voiceURI) })),
  ];
}

/** The bar, while something in this reader is being read aloud. */
export function ReadAloudBar() {
  const now = speaking.value;
  if (!now) return null;
  return (
    <div class="mail-aloud-bar" role="toolbar" aria-label={t('mail.aloud.label')}>
      <span class="mail-aloud-state" aria-live="polite">
        {now.paused ? t('mail.aloud.paused') : t('mail.aloud.reading')}
      </span>
      <span class="flex-1" />
      {now.paused ? <IconButton icon="play" label={t('mail.aloud.resume')} onClick={resumeReading} /> : <IconButton icon="pause" label={t('mail.aloud.pause')} onClick={pauseReading} />}
      <MenuButton icon="gauge" size="sm" label={t('mail.aloud.speed')} entries={speedEntries()} />
      <MenuButton icon="volume-2" size="sm" label={t('mail.aloud.voice')} entries={voiceEntries()} />
      <IconButton icon="square-stop" label={t('mail.aloud.stop')} onClick={stopReading} />
    </div>
  );
}
