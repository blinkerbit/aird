// The kit's end-to-end encryption parts that sections show (docs/e2ee-api.md §3):
//
//   <E2EEBadge status={space('list:abc').status} nameOf={displayName} />
//   <E2EEBanner onTurnOn={() => navigate('/keys/setup')} />
//   <LockedNotice />                      // "This needs your keys", Approve this device
//   <KeyChangeWarning user="asha" name="Asha Rao" />
//
// None of them loads lib/e2ee: they take what they show as props (types only).
// Their words are in the keys section's catalog (apps/keys/i18n/en.json).
// Heavier parts are imported on their own by the screens that use them:
// './qr' (QrCode), './scan' (QrScanner), './strength' (StrengthMeter),
// './word-grid', './words' (word checks), './lib' (loadE2EE), './host' (apps/keys/AlwaysOn's).
export { describeStatus, E2EEBadge, waitingNames, type BadgeTone, type E2EEBadgeProps } from './badge';
export { BANNER_HIDE_DAYS, bannerHidden, E2EEBanner, hideBanner, type E2EEBannerProps } from './banner';
export { e2eeErrorCode, e2eeErrorText } from './errors';
export { KeyChangeWarning, safetyHref, type KeyChangeWarningProps } from './key-change';
export { APPROVE_HREF, LockedNotice, SETUP_HREF, type LockedNoticeProps, type LockedReason } from './locked';
