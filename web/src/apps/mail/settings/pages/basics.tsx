// The everyday settings: how the list looks, reading, and writing.
import { Button } from '@kit/button';
import { Check } from '@kit/field';
import { t, useSetting } from '@shell';
import { ChoiceSetting, NumberChoiceSetting, NumberSetting, saveSetting, SettingsGroup, SwitchSetting, toggleIn } from '../rows';
import type { ListAction } from '../defs';
import { plural } from '../../i18n';
import { ListExtraSettings, ReorganiseArchive } from '../../list/settings';
import { MailtoHandler } from '../../compose/mailto-handler';

const LIST_ACTIONS: readonly ListAction[] = ['archive', 'delete', 'read', 'star', 'spam', 'tag', 'pin', 'snooze', 'move'];

const options = <V extends string>(prefix: string, values: readonly V[]) => values.map((value) => ({ value, label: t(`${prefix}.${value}`) }));

export function ListPage() {
  const [hover] = useSetting<readonly ListAction[]>('mail.hover_actions');
  const hoverList = hover ?? [];
  const actionChoices = options('mail.settings.listAction', [...LIST_ACTIONS, 'none'] as const);
  return (
    <>
      <SettingsGroup title={t('mail.settings.group.list')}>
        <SwitchSetting setting="mail.conversations" label={t('mail.settings.conversations')} hint={t('mail.settings.conversationsHint')} />
        <ChoiceSetting setting="mail.sort" label={t('mail.settings.sort')} options={[...options('mail.sort', ['newest', 'oldest', 'unread', 'starred', 'sender', 'subject', 'size'] as const), { value: 'custom', label: t('mail.sort.customMenu') }]} />
        <SwitchSetting setting="mail.sort_everywhere" label={t('mail.settings.sortEverywhere')} hint={t('mail.settings.sortEverywhereHint')} />
        <SwitchSetting setting="mail.group_by_date" label={t('mail.settings.groupByDate')} />
        <SwitchSetting setting="mail.unread_first" label={t('mail.settings.unreadFirst')} />
        <SwitchSetting setting="mail.pinned_on_top" label={t('mail.settings.pinnedOnTop')} />
        <ListExtraSettings />
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.look')}>
        <ChoiceSetting setting="mail.density" label={t('mail.settings.density')} options={options('mail.settings.densityChoice', ['xcompact', 'compact', 'regular', 'comfortable', 'nopics'] as const)} />
        <ChoiceSetting setting="mail.row_shape" label={t('mail.settings.rowShape')} options={options('mail.settings.rowShapeChoice', ['stacked', 'oneline', 'columns'] as const)} />
        <SwitchSetting setting="mail.preview_text" label={t('mail.settings.previewText')} />
        <SwitchSetting setting="mail.tag_tint" label={t('mail.settings.tagTint')} hint={t('mail.settings.tagTintHint')} />
        <ChoiceSetting setting="mail.panes" label={t('mail.settings.panes')} options={options('mail.settings.panesChoice', ['split', 'bottom', 'list'] as const)} />
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.quickActions')} hint={t('mail.settings.quickActionsHint')}>
        <fieldset class="mail-settings-row mail-settings-checks">
          <legend class="mail-settings-label">{t('mail.settings.hoverActions')}</legend>
          {LIST_ACTIONS.map((action) => (
            <Check
              key={action}
              label={t(`mail.settings.listAction.${action}`)}
              checked={hoverList.includes(action)}
              disabled={!hoverList.includes(action) && hoverList.length >= 5}
              onChange={(on) => void saveSetting('mail.hover_actions', toggleIn(hoverList, action, on))}
            />
          ))}
        </fieldset>
        <ChoiceSetting setting="mail.hover_style" label={t('mail.settings.hoverStyle')} options={options('mail.settings.hoverStyleChoice', ['inline', 'floating'] as const)} />
        <ChoiceSetting setting="mail.swipe_start" label={t('mail.settings.swipeStart')} hint={t('mail.settings.swipeHint')} options={actionChoices} />
        <ChoiceSetting setting="mail.swipe_end" label={t('mail.settings.swipeEnd')} options={actionChoices} />
        <ChoiceSetting setting="mail.after_action" label={t('mail.settings.afterAction')} hint={t('mail.settings.afterActionHint')} options={options('mail.settings.afterActionChoice', ['next', 'previous', 'list'] as const)} />
      </SettingsGroup>
    </>
  );
}

function TrustedSenders() {
  const [trusted] = useSetting<readonly string[]>('mail.trusted_senders');
  const list = trusted ?? [];
  if (!list.length) return <p class="mail-settings-hint">{t('mail.settings.trustedNone')}</p>;
  return (
    <ul class="mail-settings-list" aria-label={t('mail.settings.trusted')}>
      {list.map((entry) => (
        <li key={entry} class="mail-settings-item">
          <span class="mail-settings-item-main">{entry}</span>
          <Button size="xs" variant="ghost" icon="x" onClick={() => void saveSetting('mail.trusted_senders', list.filter((item) => item !== entry))}>
            {t('mail.settings.remove')}
          </Button>
        </li>
      ))}
    </ul>
  );
}

export function ReadingPage() {
  return (
    <>
      <SettingsGroup title={t('mail.settings.group.reading')}>
        <ChoiceSetting setting="mail.mark_read" label={t('mail.settings.markRead')} options={options('mail.settings.markReadChoice', ['instant', 'delay3', 'delay5', 'never'] as const)} />
        <SwitchSetting setting="mail.mark_read_on_reply" label={t('mail.settings.markReadOnReply')} />
        <ChoiceSetting setting="mail.reader_width" label={t('mail.settings.readerWidth')} options={options('mail.settings.readerWidthChoice', ['fit', 'natural'] as const)} />
        <NumberChoiceSetting setting="mail.reader_text_size" label={t('mail.settings.textSize')} options={[80, 90, 100, 110, 125, 150].map((value) => ({ value, label: `${value}%` }))} />
        <SwitchSetting setting="mail.reader_dark" label={t('mail.settings.readerDark')} hint={t('mail.settings.readerDarkHint')} />
        <SwitchSetting setting="mail.reader_my_font" label={t('mail.settings.myFont')} hint={t('mail.settings.myFontHint')} />
        <SwitchSetting setting="mail.plain_view" label={t('mail.settings.plainView')} />
        <SwitchSetting setting="mail.mono_plain" label={t('mail.settings.monoPlain')} />
        <ChoiceSetting setting="mail.reader_column" label={t('mail.settings.readerColumn')} options={options('mail.settings.readerColumnChoice', ['full', 'comfortable'] as const)} />
        <SwitchSetting setting="mail.reader_my_colours" label={t('mail.settings.myColours')} hint={t('mail.settings.myColoursHint')} />
        <SwitchSetting setting="mail.reader_still_images" label={t('mail.settings.stillImages')} hint={t('mail.settings.stillImagesHint')} />
        <SwitchSetting setting="mail.reading_mask" label={t('mail.settings.readingMask')} hint={t('mail.settings.readingMaskHint')} />
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.readerTools')}>
        <ChoiceSetting setting="mail.toolbar_position" label={t('mail.settings.toolbarPosition')} hint={t('mail.settings.toolbarPositionHint')} options={options('mail.settings.toolbarPositionChoice', ['top', 'bottom'] as const)} />
        <SwitchSetting setting="mail.toolbar_labels" label={t('mail.settings.toolbarLabels')} />
        <SwitchSetting setting="mail.quick_reply" label={t('mail.settings.quickReply')} hint={t('mail.settings.quickReplyHint')} />
        <SwitchSetting setting="mail.reply_docked" label={t('mail.settings.replyDocked')} hint={t('mail.settings.replyDockedHint')} />
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.safety')}>
        <ChoiceSetting setting="mail.remote_images" label={t('mail.settings.remoteImages')} hint={t('mail.settings.remoteImagesHint')} options={options('mail.settings.remoteImagesChoice', ['ask', 'block', 'allow'] as const)} />
        <SwitchSetting setting="mail.link_check" label={t('mail.settings.linkCheck')} hint={t('mail.settings.linkCheckHint')} />
        <ChoiceSetting setting="mail.receipts" label={t('mail.settings.receipts')} hint={t('mail.settings.receiptsHint')} options={options('mail.settings.receiptsChoice', ['ask', 'always', 'never'] as const)} />
        <div class="mail-settings-row">
          <span class="mail-settings-label">{t('mail.settings.trusted')}</span>
          <p class="mail-settings-hint">{t('mail.settings.trustedHint')}</p>
          <TrustedSenders />
        </div>
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.tidying')}>
        <ChoiceSetting setting="mail.delete_mode" label={t('mail.settings.deleteMode')} options={options('mail.settings.deleteModeChoice', ['trash', 'trashRead', 'permanent'] as const)} />
        <ChoiceSetting setting="mail.archive_mode" label={t('mail.settings.archiveMode')} options={options('mail.settings.archiveModeChoice', ['single', 'year', 'month'] as const)} />
        <ReorganiseArchive />
        <SwitchSetting setting="mail.snooze_unread" label={t('mail.settings.snoozeUnread')} />
      </SettingsGroup>
    </>
  );
}

const LANGUAGES = ['', 'en', 'hi', 'ta', 'te', 'kn', 'ml', 'mr', 'bn', 'gu', 'pa', 'ur', 'fr', 'de', 'es', 'pt', 'it', 'nl', 'ar', 'zh', 'ja', 'ko', 'ru'] as const;

function languageName(code: string): string {
  if (!code) return t('mail.settings.languageAuto');
  try {
    return new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function WritingPage() {
  return (
    <>
      <SettingsGroup title={t('mail.settings.group.sending')}>
        <NumberChoiceSetting setting="mail.undo_send" label={t('mail.settings.undoSend')} hint={t('mail.settings.undoSendHint')} options={[0, 5, 10, 20, 30].map((value) => ({ value, label: value ? plural('mail.settings.seconds', value) : t('mail.settings.off') }))} />
        <SwitchSetting setting="mail.confirm_send" label={t('mail.settings.confirmSend')} />
        <SwitchSetting setting="mail.confirm_external" label={t('mail.settings.confirmExternal')} hint={t('mail.settings.confirmExternalHint')} />
        <SwitchSetting setting="mail.check_attachments" label={t('mail.settings.checkAttachments')} hint={t('mail.settings.checkAttachmentsHint')} />
        <SwitchSetting setting="mail.ask_receipt" label={t('mail.settings.askReceipt')} />
        <SwitchSetting setting="mail.archive_on_reply" label={t('mail.settings.archiveOnReply')} hint={t('mail.settings.archiveOnReplyHint')} />
        <NumberSetting setting="mail.large_file_limit" label={t('mail.settings.largeFiles')} hint={t('mail.settings.largeFilesHint')} min={1} max={50} unit="MB" />
      </SettingsGroup>
      <SettingsGroup title={t('mail.settings.group.composing')}>
        <ChoiceSetting setting="mail.compose_format" label={t('mail.settings.format')} options={options('mail.settings.formatChoice', ['html', 'plain'] as const)} />
        <ChoiceSetting setting="mail.compose_font" label={t('mail.settings.font')} options={options('mail.settings.fontChoice', ['sans', 'serif', 'mono'] as const)} />
        <ChoiceSetting setting="mail.compose_size" label={t('mail.settings.size')} options={options('mail.settings.sizeChoice', ['small', 'normal', 'large'] as const)} />
        <ChoiceSetting setting="mail.compose_direction" label={t('mail.settings.direction')} options={options('mail.settings.directionChoice', ['auto', 'ltr', 'rtl'] as const)} />
        <ChoiceSetting setting="mail.compose_language" label={t('mail.settings.language')} hint={t('mail.settings.languageHint')} options={LANGUAGES.map((code) => ({ value: code, label: languageName(code) }))} />
        <ChoiceSetting setting="mail.compose_window" label={t('mail.settings.composeWindow')} options={options('mail.settings.composeWindowChoice', ['docked', 'full', 'window'] as const)} />
        <MailtoHandler />
      </SettingsGroup>
    </>
  );
}
