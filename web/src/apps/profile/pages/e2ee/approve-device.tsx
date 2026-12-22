// "Approve a device": find the new device by scanning the QR code it shows
// (BarcodeDetector, or jsqr on camera frames) or by typing its six words.
// lib/e2ee checks the device's keys against that code (findPending), so the
// server can't slip in a key of its own. The person then sees the device's
// name and platform and confirms.
import { useEffect, useState } from 'preact/hooks';
import { Button } from '@kit/button';
import { Dialog, type DialogSlot } from '@kit/dialog';
import { e2eeErrorText } from '@kit/e2ee';
import type { E2EELib } from '@kit/e2ee/lib';
import { QrScanner } from '@kit/e2ee/scan';
import { checkWords, DEVICE_WORDS, type WordCheck } from '@kit/e2ee/words';
import { TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout/breakpoint';
import { TabPanel, Tabs } from '@kit/tabs';
import type { PendingDevice } from '@lib/e2ee/types';
import { t } from '@shell';
import { agoText } from '../common';
import { deviceIcon } from './devices';

const APPROVE_PREFIX = 'aird-approve:';

/** Under the six-word field: how many, or which word isn't a code word. */
function wordsNote(check: WordCheck | null): string | null {
  if (!check?.words.length) return null;
  const first = check.unknown[0];
  if (first !== undefined) return t('keys.card.approve.unknownWord', { word: check.words[first] ?? '', n: first + 1 });
  if (check.words.length > DEVICE_WORDS) return t('keys.card.approve.tooMany');
  return null;
}

type Way = 'scan' | 'words';

export function ApproveDeviceDialog({ lib, slot }: Readonly<{ lib: E2EELib; slot: DialogSlot<string> }>) {
  const phone = useBreakpoint() === 'phone';
  const [way, setWay] = useState<Way>('scan');
  const [text, setText] = useState('');
  const [check, setCheck] = useState<WordCheck | null>(null);
  const [found, setFound] = useState<PendingDevice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);

  useEffect(() => {
    let live = true;
    checkWords(text, DEVICE_WORDS).then(
      (result) => {
        if (live) setCheck(result);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [text]);

  const find = async (input: { qr?: string; words?: string[] }) => {
    setError(null);
    setLooking(true);
    try {
      const device = await lib.findPending(input);
      if (!device) setError(t('keys.card.approve.notFound'));
      setFound(device);
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    } finally {
      setLooking(false);
    }
  };

  const onScan = (code: string) => {
    if (!code.startsWith(APPROVE_PREFIX)) {
      setError(t('keys.card.approve.notACode'));
      return;
    }
    void find({ qr: code }).catch(() => undefined);
  };

  const approve = async (device: PendingDevice) => {
    setError(null);
    try {
      await lib.approve(device);
    } catch (failure) {
      setError(e2eeErrorText(failure));
      throw failure;
    }
    slot.done(device.name);
  };

  const close = () => slot.done(null);
  const footer = found ? (
    <>
      <Button variant="ghost" onClick={() => setFound(null)}>
        {t('keys.back')}
      </Button>
      <Button variant="primary" icon="shield-check" onClick={() => approve(found)} onError={() => undefined}>
        {t('keys.card.approve.confirm')}
      </Button>
    </>
  ) : (
    <Button variant="ghost" onClick={close}>
      {t('keys.cancel')}
    </Button>
  );

  return (
    <Dialog open={slot.open} onClose={close} onClosed={slot.closed} title={t('keys.card.approve.title')} size="md" variant={phone ? 'sheet' : 'dialog'} footer={footer}>
      {found ? (
        <div class="e2ee-approve-found">
          <p>{t('keys.card.approve.foundLead')}</p>
          <div class="e2ee-approve-device">
            <Icon name={deviceIcon(found)} size={28} />
            <div>
              <p class="e2ee-approve-device-name">{found.name}</p>
              <p class="settings-hint">
                {found.platform === 'android' ? t('keys.card.devices.android') : t('keys.card.devices.browser')}
                {found.created ? ` · ${t('keys.card.approve.asked', { when: agoText(new Date(found.created).toISOString()) })}` : ''}
              </p>
            </div>
          </div>
          <p class="settings-warning">
            <Icon name="warning" size={16} />
            <span>{t('keys.card.approve.onlyYours')}</span>
          </p>
        </div>
      ) : (
        <div class="e2ee-approve-find">
          <p class="settings-hint">{t('keys.card.approve.lead')}</p>
          <Tabs
            idBase="e2ee-approve"
            label={t('keys.card.approve.how')}
            items={[
              { id: 'scan', label: t('keys.card.approve.scan'), icon: 'camera' },
              { id: 'words', label: t('keys.card.approve.type'), icon: 'keyboard' },
            ]}
            value={way}
            variant="pill"
            size="sm"
            onChange={(id) => {
              setWay(id as Way);
              setError(null);
            }}
          />
          {way === 'scan' ? (
            <TabPanel idBase="e2ee-approve" id="scan" active>
              <QrScanner hint={t('keys.card.approve.scanHint')} onCode={onScan} />
            </TabPanel>
          ) : (
            <TabPanel idBase="e2ee-approve" id="words" active>
            <form
              class="e2ee-approve-words"
              onSubmit={(event) => {
                event.preventDefault();
                if (check?.complete) void find({ words: [...check.words] }).catch(() => undefined);
              }}
            >
              <TextField
                label={t('keys.card.approve.wordsLabel')}
                hint={t('keys.card.approve.wordsHint')}
                value={text}
                onValue={(value) => {
                  setText(value);
                  setError(null);
                }}
                autoComplete="off"
                autoCapitalize="none"
                spellcheck={false}
                error={wordsNote(check)}
              />
              <div class="settings-row-actions">
                <Button
                  variant="primary"
                  icon="search"
                  busy={looking}
                  disabled={!check?.complete}
                  onClick={() => (check ? find({ words: [...check.words] }) : undefined)}
                  onError={() => undefined}
                >
                  {t('keys.card.approve.find')}
                </Button>
              </div>
            </form>
            </TabPanel>
          )}
        </div>
      )}
      {error ? (
        <p class="settings-error e2ee-approve-error" role="alert">
          <Icon name="circle-alert" size={16} />
          <span>{error}</span>
        </p>
      ) : null}
    </Dialog>
  );
}
