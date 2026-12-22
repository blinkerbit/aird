// What Mail's search box understands: the common fields with Mail's choices,
// plus a few mail-only fields (mailing list, sent dates, delivered-to).
import { commonFields } from '@query';
import type { FieldDef } from '@query';

export const IS_CHOICES = [
  { value: 'unread', label: 'mail.query.is.unread', icon: 'mail' },
  { value: 'read', label: 'mail.query.is.read', icon: 'mail-open' },
  { value: 'starred', label: 'mail.query.is.starred', icon: 'star' },
  { value: 'pinned', label: 'mail.query.is.pinned', icon: 'pin' },
  { value: 'answered', label: 'mail.query.is.answered', icon: 'reply' },
  { value: 'forwarded', label: 'mail.query.is.forwarded', icon: 'forward' },
  { value: 'draft', label: 'mail.query.is.draft', icon: 'square-pen' },
  { value: 'important', label: 'mail.query.is.important', icon: 'flag' },
  { value: 'muted', label: 'mail.query.is.muted', icon: 'bell-off' },
  { value: 'mentioned', label: 'mail.query.is.mentioned', icon: 'at-sign' },
] as const;

export const MAIL_FIELDS: readonly FieldDef[] = [
  ...commonFields(
    ['from', 'to', 'cc', 'bcc', 'subject', 'body', 'is', 'has', 'in', 'tag', 'before', 'after', 'on', 'older_than', 'newer_than', 'larger', 'smaller', 'header'],
    {
      is: { choices: IS_CHOICES },
      has: {
        choices: [
          { value: 'attachment', label: 'mail.query.has.attachment', icon: 'paperclip' },
          { value: 'notags', label: 'mail.query.has.noTags', icon: 'tag' },
        ],
      },
    },
  ),
  { name: 'list', label: 'mail.query.field.list', kind: 'text', icon: 'newspaper', menu: false },
  { name: 'sent_before', label: 'mail.query.field.sentBefore', kind: 'date', icon: 'send', menu: false },
  { name: 'sent_after', label: 'mail.query.field.sentAfter', kind: 'date', icon: 'send', menu: false },
  { name: 'deliveredto', label: 'mail.query.field.deliveredTo', kind: 'person', icon: 'at-sign', menu: false },
];

export const MAIL_FIELD_NAMES: readonly string[] = MAIL_FIELDS.map((field) => field.name);
