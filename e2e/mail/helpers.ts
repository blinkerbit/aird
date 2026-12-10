// Helpers for the Mail end-to-end tests: turning the new Mail on for the
// seeded people, labels from Mail's English catalog (so tests find controls by
// the words people see), and JMAP calls through Aird's mail gateway to set up
// mail and check what arrived where.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Browser, type Page } from '@playwright/test';
import { signIn, xsrfToken } from '../staging/auth';
import { checkoutRoot, kitInfo, type Person } from '../staging/kit';

const catalog = JSON.parse(readFileSync(path.join(checkoutRoot, 'web/src/apps/mail/i18n/en.json'), 'utf8')) as Record<string, string>;

/** Mail's English text for a key (without the "mail." prefix), with {placeholders} filled in. */
export function L(key: string, params: Readonly<Record<string, string | number>> = {}): string {
  const text = catalog[key] ?? catalog[`${key}.other`];
  if (text === undefined) throw new Error(`mail catalog has no "${key}"`);
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

const PLURAL_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other'];

/**
 * A regular expression for a catalog text, with each {placeholder} matching
 * anything. A plural key matches any of its forms: "changed 1 message" and
 * "changed 2 messages" are both rules.ran.
 */
export function R(key: string): RegExp {
  const texts = [catalog[key], ...PLURAL_FORMS.map((form) => catalog[`${key}.${form}`])].filter((text) => text !== undefined);
  if (!texts.length) throw new Error(`mail catalog has no "${key}"`);
  const pattern = (text: string) =>
    text
      .split(/\{\w+\}/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
  return new RegExp(texts.map(pattern).join('|'));
}

export function address(who: Person): string {
  return kitInfo().users[who].address;
}

/**
 * Everyone gets the new Mail by default (an admin sets the section's policy).
 * Returns when that happened (ms since 1970), or 0 when it was already on.
 */
export async function newMailForEveryone(browser: Browser): Promise<number> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, 'adam', '/files/');
  const state = (await (await page.request.get('/api/ui-next')).json()) as { sections: { id: string; default: number }[] };
  if (state.sections.find((section) => section.id === 'mail')?.default === 1) {
    await context.close();
    return 0;
  }
  const reply = await page.request.put('/api/ui-next/mail/policy', {
    headers: { 'Content-Type': 'application/json', 'X-XSRFToken': await xsrfToken(context) },
    data: { default: 1, optIn: true },
  });
  expect(reply.ok(), `turning on the new Mail: HTTP ${reply.status()}`).toBe(true);
  await context.close();
  return Date.now();
}

/**
 * Sign in and open Mail (or one of its settings pages); waits for the screen
 * (a first load on a busy server can take a while).
 */
export async function openMail(page: Page, who: Person, url = '/mail'): Promise<void> {
  const started = Date.now();
  await signIn(page, who, url);
  const screen = url.startsWith('/mail/settings') ? '.mail-settings' : '.mail-screen';
  await expect(page.locator(screen).first()).toBeVisible({ timeout: 90_000 });
  console.log(`${who}: Mail open after ${Date.now() - started} ms`);
}

interface Session {
  apiUrl: string;
  primaryAccounts: Record<string, string>;
}

type Call = [string, Record<string, unknown>, string];
type Answer = [string, Record<string, unknown>, string];

// x:MailRule is Stalwart's own, under its capability.
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission', 'urn:stalwart:jmap'];

/** JMAP as whoever `page` is signed in as. */
export class Jmap {
  private constructor(
    private readonly page: Page,
    private readonly session: Session,
  ) {}

  static async open(page: Page): Promise<Jmap> {
    const reply = await page.request.get('/api/mail/jmap', { headers: { Accept: 'application/json' } });
    expect(reply.ok(), `mail gateway session: HTTP ${reply.status()}`).toBe(true);
    return new Jmap(page, (await reply.json()) as Session);
  }

  get account(): string {
    const id = this.session.primaryAccounts['urn:ietf:params:jmap:mail'];
    if (!id) throw new Error('no primary mail account');
    return id;
  }

  async call(calls: readonly Call[]): Promise<Answer[]> {
    const reply = await this.page.request.post(this.session.apiUrl, {
      headers: { 'Content-Type': 'application/json', 'X-XSRFToken': await xsrfToken(this.page.context()) },
      data: { using: USING, methodCalls: calls },
    });
    expect(reply.ok(), `JMAP: HTTP ${reply.status()}`).toBe(true);
    const answers = ((await reply.json()) as { methodResponses: Answer[] }).methodResponses;
    const failed = answers.find(([name]) => name === 'error');
    if (failed) throw new Error(`JMAP error: ${JSON.stringify(failed[1])}`);
    return answers;
  }

  /** A folder's id by role ("inbox", "drafts", "sent") or by name. */
  async folder(roleOrName: string): Promise<string | null> {
    const [[, result]] = (await this.call([['Mailbox/get', { accountId: this.account, properties: ['id', 'name', 'role'] }, 'b']])) as [Answer];
    const list = (result.list as { id: string; name: string; role: string | null }[]) ?? [];
    return list.find((box) => box.role === roleOrName)?.id ?? list.find((box) => box.name === roleOrName)?.id ?? null;
  }

  /** Make a folder at the top level; returns its id. */
  async makeFolder(name: string): Promise<string> {
    const known = await this.folder(name);
    if (known) return known;
    const [[, result]] = (await this.call([['Mailbox/set', { accountId: this.account, create: { f: { name, parentId: null } } }, 'm']])) as [Answer];
    const id = (result.created as Record<string, { id: string }> | undefined)?.f?.id;
    if (!id) throw new Error(`could not make folder ${name}: ${JSON.stringify(result.notCreated)}`);
    return id;
  }

  /** Send plain mail now. */
  async send(to: string, subject: string, text: string): Promise<void> {
    const drafts = await this.folder('drafts');
    const sent = await this.folder('sent');
    const [[, identities]] = (await this.call([['Identity/get', { accountId: this.account }, 'i']])) as [Answer];
    const identity = (identities.list as { id: string; email: string }[])[0];
    if (!drafts || !identity) throw new Error('no Drafts folder or identity to send from');
    const [[, made]] = (await this.call([
      [
        'Email/set',
        {
          accountId: this.account,
          create: {
            m: {
              mailboxIds: { [drafts]: true },
              keywords: { $draft: true, $seen: true },
              from: [{ email: identity.email }],
              to: [{ email: to }],
              subject,
              bodyValues: { b: { value: text } },
              textBody: [{ partId: 'b', type: 'text/plain' }],
            },
          },
        },
        'e',
      ],
    ])) as [Answer];
    const emailId = (made.created as Record<string, { id: string }> | undefined)?.m?.id;
    if (!emailId) throw new Error(`draft not saved: ${JSON.stringify(made.notCreated)}`);
    const onSent: Record<string, unknown> = { 'keywords/$draft': null, [`mailboxIds/${drafts}`]: null, ...(sent ? { [`mailboxIds/${sent}`]: true } : {}) };
    const [[, submitted]] = (await this.call([
      ['EmailSubmission/set', { accountId: this.account, create: { s: { identityId: identity.id, emailId } }, onSuccessUpdateEmail: { '#s': onSent } }, 's'],
    ])) as [Answer];
    if (!(submitted.created as Record<string, unknown> | undefined)?.s) throw new Error(`not sent: ${JSON.stringify(submitted.notCreated)}`);
  }

  /**
   * Put a message straight into a folder, as if it had arrived (no sending):
   * from, subject, text, when it came, and optionally read and threading ids.
   */
  async plant(folder: string, mail: Planted): Promise<{ id: string; threadId: string }> {
    const ids = (key: 'messageId' | 'inReplyTo' | 'references', value?: string) => (value ? { [key]: [value] } : {});
    const [[, made]] = (await this.call([
      [
        'Email/set',
        {
          accountId: this.account,
          create: {
            p: {
              mailboxIds: { [folder]: true },
              keywords: mail.read ? { $seen: true } : {},
              from: [mail.from],
              to: [{ email: mail.to }],
              subject: mail.subject,
              receivedAt: mail.receivedAt,
              ...ids('messageId', mail.messageId),
              ...ids('inReplyTo', mail.inReplyTo),
              ...ids('references', mail.inReplyTo),
              bodyValues: { b: { value: mail.text } },
              textBody: [{ partId: 'b', type: 'text/plain' }],
            },
          },
        },
        'p',
      ],
    ])) as [Answer];
    const created = (made.created as Record<string, { id: string; threadId: string }> | undefined)?.p;
    if (!created) throw new Error(`could not put mail in: ${JSON.stringify(made.notCreated)}`);
    return created;
  }

  /** Ids of mail with this exact subject, optionally only in one folder. */
  async find(subject: string, folder?: string): Promise<string[]> {
    const filter: Record<string, unknown> = { subject };
    if (folder) filter.inMailbox = folder;
    const [, [, got]] = (await this.call([
      ['Email/query', { accountId: this.account, filter, sort: [{ property: 'receivedAt', isAscending: false }], limit: 20 }, 'q'],
      ['Email/get', { accountId: this.account, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['id', 'subject', 'mailboxIds'] }, 'g'],
    ])) as [Answer, Answer];
    return ((got.list as { id: string; subject: string }[]) ?? []).filter((email) => email.subject === subject).map((email) => email.id);
  }

  /** Wait until mail with this subject is there (in the folder, when given). */
  async arrives(subject: string, folder?: string, timeout = 90_000): Promise<string> {
    let found: string[] = [];
    await expect
      .poll(
        async () => {
          found = await this.find(subject, folder);
          return found.length;
        },
        { timeout, intervals: [1000, 2000, 3000] },
      )
      .toBeGreaterThan(0);
    return found[0] ?? '';
  }

  /** Delete rules and mail a run left behind, so a second run starts clean. */
  async forgetSubjects(subjects: readonly string[]): Promise<void> {
    const ids = (await Promise.all(subjects.map((subject) => this.find(subject)))).flat();
    if (ids.length) await this.call([['Email/set', { accountId: this.account, destroy: ids }, 'd']]);
  }

  /** Delete the rules with this name. */
  async deleteRule(name: string): Promise<void> {
    const [[, got]] = (await this.call([['x:MailRule/get', { accountId: this.account, ids: null, properties: ['id', 'name'] }, 'r']])) as [Answer];
    const ids = ((got.list as { id: string; name: string }[]) ?? []).filter((rule) => rule.name === name).map((rule) => rule.id);
    if (ids.length) await this.call([['x:MailRule/set', { accountId: this.account, destroy: ids }, 'd']]);
  }
}

/** A message for Jmap.plant(). */
export interface Planted {
  readonly from: { readonly name: string; readonly email: string };
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  /** ISO time it arrived. */
  readonly receivedAt: string;
  readonly read?: boolean;
  /** Its Message-ID, without <>. */
  readonly messageId?: string;
  /** The Message-ID it answers (also used as References). */
  readonly inReplyTo?: string;
}

/** ISO time this many seconds from now (negative: in the past). */
export function secondsFromNow(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** A unique tag for this run, so mail from earlier runs never matches. */
export function runTag(): string {
  return Date.now().toString(36).slice(-6);
}
