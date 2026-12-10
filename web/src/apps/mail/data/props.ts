// Which properties Mail asks for, by use. Lists ask for little, so 10,000 rows
// stay light in the cache; the reader asks for the rest when a message opens.

/** One row of the message list. */
export const ROW_PROPS = [
  'id',
  'threadId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'cc',
  'subject',
  'receivedAt',
  'sentAt',
  'size',
  'preview',
  'hasAttachment',
] as const;

/** Each message of a conversation, for the row's names, count and bold state. */
export const MEMBER_PROPS = ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'to', 'receivedAt', 'subject'] as const;

/** Headers the reader shows (badges, details, banners). */
export const HEADER_PROPS = [
  'header:List-Id:asText',
  'header:List-Unsubscribe:asURLs',
  'header:List-Unsubscribe-Post:asText',
  'header:List-Post:asURLs',
  'header:List-Archive:asURLs',
  // Every instance: the reader trusts the topmost, which Aird's mail server added (reader/headers.ts).
  'header:Authentication-Results:asText:all',
  'header:Received-SPF:asText:all',
  'header:X-Spam-Score:asText:all',
  'header:X-Spam-Result:asText:all',
  'header:X-Spam-Status:asText:all',
  'header:Importance:asText',
  'header:X-Priority:asText',
  'header:Disposition-Notification-To:asAddresses',
  'header:Delivered-To:asAddresses:all',
  // Raw: RFC 8621 allows no other form for Received and Return-Path, and
  // Stalwart rejects the whole Email/get over one such property
  // (data/header-forms.test.ts checks every form Mail asks for).
  'header:Received:all',
  'header:X-Original-To:asAddresses',
  'header:Return-Path',
  'header:BIMI-Indicator:asText',
] as const;

/**
 * A message opened in the reader, as the engine keeps it. Body text is not
 * here: the engine's Email/get doesn't ask the server to fill bodyValues, so
 * the reader loads bodies itself (data/bodies.ts) and keeps them on the page.
 */
export const DETAIL_PROPS = [
  ...ROW_PROPS,
  'blobId',
  'messageId',
  'inReplyTo',
  'references',
  'sender',
  'bcc',
  'replyTo',
  'textBody',
  'htmlBody',
  'attachments',
  ...HEADER_PROPS,
] as const;

/** Email/get arguments that fill bodyValues (bodies over 1 MB arrive truncated and say so). */
export const BODY_ARGS = { fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: 1_000_000 } as const;

export const MAILBOX_PROPS = [
  'id',
  'name',
  'parentId',
  'role',
  'sortOrder',
  'totalEmails',
  'unreadEmails',
  'totalThreads',
  'unreadThreads',
  'myRights',
  'isSubscribed',
] as const;

export const IDENTITY_PROPS = ['id', 'name', 'email', 'replyTo', 'bcc', 'textSignature', 'htmlSignature', 'mayDelete'] as const;
