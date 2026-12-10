// A message's details, opened from "to …" under the sender: everyone it went
// to, when it was sent, received and delivered, how the sender checked out
// (SPF, DKIM and DMARC as Aird's mail server saw them, in plain words), the
// server it came from, the spam score, and the ids and list headers.
import type { ComponentChildren } from 'preact';
import { t } from '@shell';
import type { Email, EmailAddress } from '../data/types';
import { addressLabel, fullTime } from '../list/MailRow';
import { arrivalHop, authLines, deliveredTo, listInfo, listLinks, listName, receivedTime, spamScore, spamVerdict, type AuthLine } from './headers';
import { Person } from './people';

type Verdict = 'pass' | 'fail' | 'none' | 'error';

/** pass, fail (fail, softfail, policy), none (none, neutral) or error (temperror, permerror). */
export function verdictOf(result: string): Verdict {
  if (result === 'pass') return 'pass';
  if (result === 'fail' || result === 'softfail' || result === 'policy') return 'fail';
  if (result === 'none' || result === 'neutral') return 'none';
  return 'error';
}

const EXPLAIN: Readonly<Record<AuthLine['method'], Readonly<Record<Verdict, string>>>> = {
  spf: { pass: 'mail.details.spfPass', fail: 'mail.details.spfFail', none: 'mail.details.spfNone', error: 'mail.details.checkError' },
  dkim: { pass: 'mail.details.dkimPass', fail: 'mail.details.dkimFail', none: 'mail.details.dkimNone', error: 'mail.details.checkError' },
  dmarc: { pass: 'mail.details.dmarcPass', fail: 'mail.details.dmarcFail', none: 'mail.details.dmarcNone', error: 'mail.details.checkError' },
};

const METHOD: Readonly<Record<AuthLine['method'], string>> = { spf: 'SPF', dkim: 'DKIM', dmarc: 'DMARC' };

/** One check in plain words: "DKIM: passed. Signed by shop.example: …". */
export function explainAuth(line: AuthLine): string {
  const key = EXPLAIN[line.method][verdictOf(line.result)] as `mail.${string}`;
  return t(key, { domain: line.domain });
}

/** Return-Path, raw ("<bounce@x.example>"): its domain. */
function mailedBy(email: Email): string | null {
  const raw = (email as unknown as Record<string, unknown>)['header:Return-Path'];
  const address = typeof raw === 'string' ? (/<([^<>@\s]+@[^<>\s]+)>/.exec(raw)?.[1] ?? raw.trim()) : '';
  const domain = address.includes('@') ? address.split('@').pop() : '';
  return domain ? domain.toLowerCase() : null;
}

/** Message ids without their angle brackets. */
function ids(list: readonly string[] | null | undefined): string {
  return (list ?? []).map((id) => id.replace(/^<|>$/g, '')).join('\n');
}

function People({ list }: Readonly<{ list: readonly EmailAddress[] | null | undefined }>) {
  return (
    <>
      {(list ?? []).map((address, index) => (
        <span key={`${address.email}-${index}`} class="mail-details-person">
          <Person person={address}>{addressLabel(address)}</Person>
          {address.name ? <span class="text-fg-muted"> &lt;{address.email}&gt;</span> : null}
          {index < (list?.length ?? 0) - 1 ? ', ' : ''}
        </span>
      ))}
    </>
  );
}

function Row({ label, children }: Readonly<{ label: string; children: ComponentChildren }>) {
  return (
    <div class="mail-details-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function AuthRows({ email }: Readonly<{ email: Email }>) {
  const lines = authLines(email);
  if (!lines.length) return <Row label={t('mail.details.security')}>{t('mail.details.noChecks')}</Row>;
  return (
    <Row label={t('mail.details.security')}>
      <ul class="mail-details-checks">
        {lines.map((line) => {
          const verdict = verdictOf(line.result);
          return (
            <li key={line.method} data-verdict={verdict}>
              <span class="mail-details-check">
                {METHOD[line.method]} · {line.result}
              </span>{' '}
              <span class="text-fg-muted">{explainAuth(line)}</span>
            </li>
          );
        })}
      </ul>
    </Row>
  );
}

function ServerRow({ email }: Readonly<{ email: Email }>) {
  const hop = arrivalHop(email);
  if (!hop) return null;
  const name = hop.reverse ?? hop.helo;
  return (
    <Row label={t('mail.details.server')}>
      {hop.reverse ? t('mail.details.serverNamed', { name: hop.reverse, ip: hop.ip ?? '' }) : t('mail.details.serverUnnamed', { ip: hop.ip ?? '', helo: name ?? '' })}
    </Row>
  );
}

function SpamRow({ email }: Readonly<{ email: Email }>) {
  const score = spamScore(email);
  if (score === null) return null;
  const verdict = spamVerdict(email);
  let text = t('mail.details.spamScore', { score: String(score) });
  if (verdict === true) text = t('mail.details.spamScoreJunk', { score: String(score) });
  else if (verdict === false) text = t('mail.details.spamScoreClean', { score: String(score) });
  return <Row label={t('mail.details.spam')}>{text}</Row>;
}

function TimeRows({ email }: Readonly<{ email: Email }>) {
  const sent = email.sentAt ? Date.parse(email.sentAt) : null;
  const received = receivedTime(email);
  const delivered = email.receivedAt ? Date.parse(email.receivedAt) : null;
  return (
    <>
      {sent ? <Row label={t('mail.details.sent')}>{fullTime(sent)}</Row> : null}
      {received ? <Row label={t('mail.details.received')}>{fullTime(received)}</Row> : null}
      {delivered ? <Row label={t('mail.details.delivered')}>{fullTime(delivered)}</Row> : null}
    </>
  );
}

function ListRows({ email }: Readonly<{ email: Email }>) {
  const list = listInfo(email);
  if (!list) return null;
  const links = listLinks(email);
  return (
    <>
      <Row label={t('mail.details.list')}>{listName(list) ?? list.id ?? ''}</Row>
      {list.urls.length ? <Row label={t('mail.details.unsubscribe')}>{list.urls.join('\n')}</Row> : null}
      {links.post.length ? <Row label={t('mail.details.listPost')}>{links.post.join('\n')}</Row> : null}
      {links.archive.length ? <Row label={t('mail.details.listArchive')}>{links.archive.join('\n')}</Row> : null}
    </>
  );
}

/** The details table for one message. */
export function MessageDetails({ email }: Readonly<{ email: Email }>) {
  const via = mailedBy(email);
  const delivered = deliveredTo(email);
  return (
    <dl class="mail-details">
      <Row label={t('mail.details.from')}>
        <People list={email.from} />
      </Row>
      {email.replyTo?.length ? (
        <Row label={t('mail.details.replyTo')}>
          <People list={email.replyTo} />
        </Row>
      ) : null}
      {email.to?.length ? (
        <Row label={t('mail.details.to')}>
          <People list={email.to} />
        </Row>
      ) : null}
      {email.cc?.length ? (
        <Row label={t('mail.details.cc')}>
          <People list={email.cc} />
        </Row>
      ) : null}
      {email.bcc?.length ? (
        <Row label={t('mail.details.bcc')}>
          <People list={email.bcc} />
        </Row>
      ) : null}
      {delivered.length ? <Row label={t('mail.details.deliveredTo')}>{delivered.join(', ')}</Row> : null}
      <TimeRows email={email} />
      <Row label={t('mail.details.subject')}>{email.subject ?? ''}</Row>
      {via ? <Row label={t('mail.details.mailedBy')}>{via}</Row> : null}
      <AuthRows email={email} />
      <ServerRow email={email} />
      <SpamRow email={email} />
      {email.messageId?.length ? <Row label={t('mail.details.messageId')}>{ids(email.messageId)}</Row> : null}
      {email.inReplyTo?.length ? <Row label={t('mail.details.inReplyTo')}>{ids(email.inReplyTo)}</Row> : null}
      {email.references?.length ? (
        <Row label={t('mail.details.references')}>
          <span class="mail-details-ids">{ids(email.references)}</span>
        </Row>
      ) : null}
      <ListRows email={email} />
    </dl>
  );
}
