// When a shared link can't be opened: gone, expired, or for named people only.
import { Icon } from '@kit/icons';
import { t } from '@lib/i18n';
import { loginUrl, sharePath } from './api';
import type { GuestView } from './boot';

type NoticeKind = Extract<GuestView, 'missing' | 'expired' | 'people' | 'refused'>;

const ICON: Readonly<Record<NoticeKind, string>> = { missing: 'unlink', expired: 'clock', people: 'lock', refused: 'lock' };

export function NoticeView({ kind, sid }: Readonly<{ kind: NoticeKind; sid: string }>) {
  return (
    <div class="share-guest-card share-guest-notice">
      <Icon name={ICON[kind]} size={32} />
      <h1 class="share-guest-title">{t(`public-share.notice.${kind}.title`)}</h1>
      <p class="share-muted">{t(`public-share.notice.${kind}.body`)}</p>
      {kind === 'people' && sid ? (
        <a class="btn kit-btn btn-primary" href={loginUrl(sharePath(sid))}>
          <Icon name="log-in" size={18} />
          {t('public-share.signIn')}
        </a>
      ) : null}
      {kind === 'refused' ? (
        <a class="btn kit-btn btn-ghost" href="/">
          {t('public-share.notice.home')}
        </a>
      ) : null}
    </div>
  );
}
