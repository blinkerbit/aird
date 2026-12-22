// Admin → Security → Admin recovery (docs/e2ee-admin-recovery.md §4, §7).
// security.tsx shows it only when GET /api/admin/keys/recovery answers (it is
// 404 while the operator's deploy setting is off) and loads this file only
// then. Its words are in the keys catalog, with every other E2EE word.
//   Recovery key      the current key's id in groups of four, who made it and
//                     when. "Create recovery key" and "Make a new key" open
//                     the kit guide at /keys/admin-key (the keys section, where
//                     the kit's PDF and print live). The earlier keys, and the
//                     limits said plainly.
//   Managed accounts  email domains (chips), accounts (a checkbox list with a
//                     filter, "Select all shown" and "Clear") and patterns.
//                     Preview lists who matches; Save asks first when someone
//                     would stop being managed (their admin lock is deleted).
//   Who is managed    the managed accounts and their lock, with counts.
//   Recover           pick a protected account, type or scan the kit, find the
//                     new device by its code or six words, approve. The kit's
//                     words and the account's keys stay in this browser
//                     (lib/e2ee openRecovery), wiped when done or on leaving.
import { useEffect, useRef, useState } from 'preact/hooks';
import { EngineError, getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { Chip } from '@kit/chip';
import { confirmDialog } from '@kit/dialog';
import { e2eeErrorText } from '@kit/e2ee';
import { registerE2EEIcons } from '@kit/e2ee/icons';
import { loadE2EE, type E2EELib } from '@kit/e2ee/lib';
import { QrScanner } from '@kit/e2ee/scan';
import { checkWords, DEVICE_WORDS, KIT_WORDS, type WordCheck } from '@kit/e2ee/words';
import { Check, RadioGroup, SearchField, TextArea, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { ErrorState, Skeleton } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import type { PendingDevice, Recovery } from '@lib/e2ee';
import { navigate, t } from '@shell';
import { markSaved, SettingsGroup } from '@shell/parts/settings';
import { dateText, Outcome, problem, whenText } from '../common';
import { loadKeysPeople } from './security';

registerE2EEIcons();

export interface RecoveryKey {
  readonly id: string;
  readonly by: string;
  /** ms */
  readonly created: number;
  /** The key id in groups of four, for reading out. */
  readonly fingerprint: string;
}

export interface RetiredKey {
  readonly id: string;
  readonly by: string;
  readonly created: number;
  readonly retiredAt: number | null;
}

export interface ManagedRules {
  readonly domains: readonly string[];
  readonly people: readonly string[];
  readonly patterns: readonly string[];
}

export interface RecoveryInfo {
  readonly key: RecoveryKey | null;
  /** Newest first. */
  readonly history: readonly RetiredKey[];
  readonly rules: ManagedRules;
  readonly counts: { readonly managed: number; readonly off: number; readonly protected: number; readonly waiting: number };
}

export type LockState = 'protected' | 'waiting' | 'off';

export interface ManagedPerson {
  readonly user: string;
  readonly email?: string;
  readonly state: 'off' | 'on';
  readonly lock: LockState;
}

/** Who a set of rules marks: `total` in all, at most 500 of them listed. */
export interface ManagedList {
  readonly total: number;
  readonly people: readonly ManagedPerson[];
}

export interface RecoverySectionProps {
  readonly initial: RecoveryInfo;
}

export const MAX_DOMAINS = 200;
export const MAX_PATTERNS = 20;
export const PATTERN_MAX = 200;
const PICK_SHOWN = 20;
const FILTER_WAIT_MS = 250;
const APPROVE_PREFIX = 'aird-approve:';

const RECOVERY = '/api/admin/keys/recovery';
const http = () => getEngine().http;
// async, so an engine that has gone (sign-out, a test's teardown) is a rejection the caller handles, not a throw.
export const previewRules = async (rules: ManagedRules) => http().post<ManagedList>(`${RECOVERY}/preview`, rules);
export const saveRules = async (rules: ManagedRules) => http().put<RecoveryInfo>(`${RECOVERY}/rules`, rules);
export const loadManaged = async (q = '') => http().get<ManagedList>(`${RECOVERY}/people`, q ? { query: { q } } : undefined);

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);

/** A domain as the rules keep it (lower case, no leading @), or null when it isn't a hostname with a dot. */
export function cleanDomain(text: string): string | null {
  const domain = text.trim().toLowerCase().replace(/^@+/, '').replace(/\.$/, '');
  return HOSTNAME.test(domain) ? domain : null;
}

/** The server's code for a refusal: the body's `error`, or an E2EEError's code. */
function codeOf(failure: unknown): string {
  if (failure instanceof EngineError) return failure.reason ?? failure.message.split(':')[0] ?? '';
  const { name, code, message } = (failure ?? {}) as { name?: unknown; code?: unknown; message?: unknown };
  if (name === 'E2EEError' && typeof code === 'string') return code;
  return typeof message === 'string' ? (message.split(':')[0] ?? '') : '';
}

function compiles(pattern: string): boolean {
  try {
    return typeof new RegExp(pattern, 'i').source === 'string';
  } catch {
    return false;
  }
}

/**
 * Which pattern a 422 bad_pattern is about. The engine keeps the code and the
 * detail text but not the body's other fields, so: the detail when it holds
 * the index, else the first pattern this browser can't compile either.
 */
export function badPatternIndex(failure: unknown, patterns: readonly string[]): number | null {
  const detail = failure instanceof EngineError ? failure.message : '';
  const told = /^(?:bad_pattern:)?(\d+)$/.exec(detail);
  if (told) {
    const at = Number(told[1]);
    if (at < patterns.length) return at;
  }
  const at = patterns.findIndex((pattern) => !compiles(pattern));
  return at < 0 ? null : at;
}

/** Whether any domain, account or pattern of `before` is gone from `after` (only then can anyone stop being managed). */
export function dropsRules(before: ManagedRules, after: ManagedRules): boolean {
  const gone = (was: readonly string[], now: readonly string[], fold: (value: string) => string) => {
    const kept = new Set(now.map(fold));
    return was.some((value) => !kept.has(fold(value)));
  };
  const lower = (value: string) => value.toLowerCase();
  return gone(before.domains, after.domains, lower) || gone(before.people, after.people, lower) || gone(before.patterns, after.patterns, (value) => value);
}

function LockBadge({ lock }: Readonly<{ lock: LockState }>) {
  const icon: Record<LockState, string> = { protected: 'shield-check', waiting: 'clock', off: 'lock-open' };
  return (
    <span class={`admin-recovery-state is-${lock}`}>
      <Icon name={icon[lock]} size={14} />
      {t(`keys.recovery.lock.${lock}`)}
    </span>
  );
}

function PeopleTable({ people }: Readonly<{ people: readonly ManagedPerson[] }>) {
  return (
    <div class="admin-table-wrap">
      <table class="admin-table">
        <thead>
          <tr>
            <th>{t('keys.recovery.col.user')}</th>
            <th>{t('keys.recovery.col.email')}</th>
            <th>{t('keys.recovery.col.encryption')}</th>
            <th>{t('keys.recovery.col.lock')}</th>
          </tr>
        </thead>
        <tbody>
          {people.map((person) => (
            <tr key={person.user}>
              <td>{person.user}</td>
              <td class="admin-details">{person.email ?? ''}</td>
              <td>{person.state === 'on' ? t('keys.admin.on') : t('keys.admin.off')}</td>
              <td class="admin-nowrap">
                <LockBadge lock={person.lock} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---- the key --------------------------------------------------------------

/** This admin's own encryption isn't on here: `why` says what for (making the key, or recovering). */
function OwnKeysNote({ why }: Readonly<{ why: 'key' | 'recover' }>) {
  return (
    <div class="settings-row settings-warning admin-warning" role="note">
      <Icon name="warning" size={16} />
      <span>{t(why === 'key' ? 'keys.recovery.key.needsOwn' : 'keys.recovery.recover.needsOwn')}</span>
      <Button size="sm" variant="ghost" iconRight="chevron-right" onClick={() => navigate('/profile/security')}>
        {t('keys.recovery.key.toSecurity')}
      </Button>
    </div>
  );
}

function KeyGroup({ info, ready, checked }: Readonly<{ info: RecoveryInfo; ready: boolean; checked: boolean }>) {
  const { key, history } = info;
  const renew = async () => {
    const ok = await confirmDialog({
      title: t('keys.recovery.key.newTitle'),
      body: t('keys.recovery.key.newBody'),
      confirmLabel: t('keys.recovery.key.new'),
      danger: true,
    });
    if (ok) navigate('/keys/admin-key?new=1');
  };
  return (
    <SettingsGroup title={t('keys.recovery.title')} hint={t('keys.recovery.hint')}>
      {key ? (
        <div class="settings-row admin-copy-row admin-recovery-key">
          <div class="admin-copy-main">
            <span class="admin-copy-label">{t('keys.recovery.key.id')}</span>
            <code class="admin-copy-value admin-recovery-fingerprint">{key.fingerprint}</code>
            <span class="settings-hint">{t('keys.recovery.key.made', { name: key.by, when: dateText(iso(key.created)) })}</span>
          </div>
        </div>
      ) : (
        <p class="settings-row settings-hint">{t('keys.recovery.key.none')}</p>
      )}
      {checked && !ready ? <OwnKeysNote why="key" /> : null}
      <div class="settings-row admin-form-foot">
        {key ? (
          <Button variant="secondary" icon="refresh" disabled={!ready} onClick={renew}>
            {t('keys.recovery.key.new')}
          </Button>
        ) : (
          <Button variant="primary" icon="key-round" disabled={!ready} onClick={() => navigate('/keys/admin-key')}>
            {t('keys.recovery.key.create')}
          </Button>
        )}
      </div>
      {history.length ? (
        <details class="settings-row admin-more">
          <summary>
            <Icon name="history" size={16} />
            {t('keys.recovery.key.history')}
          </summary>
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>{t('keys.recovery.key.id')}</th>
                  <th>{t('keys.recovery.key.madeBy')}</th>
                  <th>{t('keys.recovery.key.madeOn')}</th>
                  <th>{t('keys.recovery.key.retired')}</th>
                </tr>
              </thead>
              <tbody>
                {history.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <code>{item.id}</code>
                    </td>
                    <td>{item.by}</td>
                    <td class="admin-nowrap">{dateText(iso(item.created))}</td>
                    <td class="admin-nowrap">{dateText(iso(item.retiredAt))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
      <details class="settings-row admin-more">
        <summary>
          <Icon name="info" size={16} />
          {t('keys.recovery.limits.title')}
        </summary>
        <ul class="e2ee-sees admin-recovery-limits">
          <li>{t('keys.recovery.limits.one')}</li>
          <li>{t('keys.recovery.limits.devices')}</li>
          <li>{t('keys.recovery.limits.lost')}</li>
          <li>{t('keys.recovery.limits.pinned')}</li>
        </ul>
      </details>
    </SettingsGroup>
  );
}

// ---- the rules ------------------------------------------------------------

function DomainChips({ domains, onChange }: Readonly<{ domains: readonly string[]; onChange: (domains: readonly string[]) => void }>) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    if (!text.trim()) return;
    const domain = cleanDomain(text);
    if (!domain) {
      setError(t('keys.recovery.domainBad'));
      return;
    }
    if (domains.includes(domain)) {
      setError(t('keys.recovery.domainTwice', { domain }));
      return;
    }
    if (domains.length >= MAX_DOMAINS) {
      setError(t('keys.recovery.domainsFull', { count: MAX_DOMAINS }));
      return;
    }
    onChange([...domains, domain]);
    setText('');
    setError(null);
  };
  return (
    <div class="settings-row admin-recovery-part" role="group" aria-label={t('keys.recovery.domains')}>
      <p class="admin-subtitle">{t('keys.recovery.domains')}</p>
      <p class="settings-hint">{t('keys.recovery.domainsHint')}</p>
      <div class="admin-recovery-chips" aria-live="polite">
        {domains.length ? (
          domains.map((domain) => <Chip key={domain} label={domain} icon="globe" size="sm" onRemove={() => onChange(domains.filter((other) => other !== domain))} />)
        ) : (
          <span class="settings-hint">{t('keys.recovery.domainsNone')}</span>
        )}
      </div>
      <div class="admin-inline-form">
        <TextField
          label={t('keys.recovery.domainLabel')}
          placeholder={t('keys.recovery.domainPlaceholder')}
          value={text}
          onValue={(value) => {
            setText(value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ',') {
              event.preventDefault();
              add();
            }
          }}
          error={error}
          autoComplete="off"
          autoCapitalize="none"
          spellcheck={false}
          size="sm"
        />
        <Button size="sm" variant="secondary" icon="plus" onClick={add} disabled={!text.trim()}>
          {t('keys.recovery.add')}
        </Button>
      </div>
    </div>
  );
}

function AccountChecks({ chosen, onChange }: Readonly<{ chosen: readonly string[]; onChange: (people: readonly string[]) => void }>) {
  const [names, setNames] = useState<readonly string[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const load = () => {
    setFailed(false);
    loadKeysPeople().then((people) => setNames(people.map((person) => person.user)), () => setFailed(true));
  };
  useEffect(load, []);

  if (failed) return <ErrorState title={t('keys.recovery.peopleFailed')} onRetry={load} />;
  if (!names) return <Skeleton lines={4} />;
  const all = [...new Set([...names, ...chosen])].sort((a, b) => a.localeCompare(b));
  const query = filter.trim().toLowerCase();
  const shown = query ? all.filter((name) => name.toLowerCase().includes(query)) : all;
  const picked = new Set(chosen);
  return (
    <fieldset class="settings-row admin-checks admin-recovery-part">
      <legend>{t('keys.recovery.people')}</legend>
      <div class="admin-recovery-tools">
        <SearchField label={t('keys.recovery.peopleFilter')} placeholder={t('keys.recovery.peopleFilter')} value={filter} onValue={setFilter} size="sm" />
        <Button size="sm" variant="ghost" icon="list-checks" disabled={!shown.length} onClick={() => onChange([...new Set([...chosen, ...shown])])}>
          {t('keys.recovery.selectShown')}
        </Button>
        <Button size="sm" variant="ghost" icon="x" disabled={!chosen.length} onClick={() => onChange([])}>
          {t('keys.recovery.clear')}
        </Button>
        <span class="settings-hint admin-recovery-count" aria-live="polite">
          {t('keys.recovery.selected', { count: chosen.length })}
        </span>
      </div>
      <div class="admin-checks admin-checks-scroll admin-recovery-checks">
        {shown.map((name) => (
          <Check key={name} label={name} checked={picked.has(name)} onChange={(on) => onChange(on ? [...chosen, name] : chosen.filter((other) => other !== name))} />
        ))}
      </div>
      {shown.length ? null : <p class="settings-hint">{t('keys.recovery.peopleNoMatch')}</p>}
    </fieldset>
  );
}

function PatternList({ patterns, bad, onChange }: Readonly<{ patterns: readonly string[]; bad: number | null; onChange: (patterns: readonly string[]) => void }>) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const pattern = text.trim();
    if (!pattern) return;
    if (pattern.length > PATTERN_MAX) {
      setError(t('keys.recovery.patternLong', { count: PATTERN_MAX }));
      return;
    }
    if (patterns.includes(pattern)) {
      setError(t('keys.recovery.patternTwice'));
      return;
    }
    if (patterns.length >= MAX_PATTERNS) {
      setError(t('keys.recovery.patternsFull', { count: MAX_PATTERNS }));
      return;
    }
    onChange([...patterns, pattern]);
    setText('');
    setError(null);
  };
  return (
    <div class="settings-row admin-recovery-part" role="group" aria-label={t('keys.recovery.patterns')}>
      <p class="admin-subtitle">{t('keys.recovery.patterns')}</p>
      <p class="settings-hint">{t('keys.recovery.patternsHint')}</p>
      {patterns.length ? (
        <ol class="admin-recovery-patterns">
          {patterns.map((pattern, at) => (
            <li key={pattern} class={at === bad ? 'is-bad' : undefined} aria-invalid={at === bad ? 'true' : undefined}>
              <code>{pattern}</code>
              {at === bad ? (
                <span class="settings-error admin-recovery-bad">
                  <Icon name="circle-alert" size={14} />
                  {t('keys.recovery.patternBad')}
                </span>
              ) : null}
              <IconButton icon="trash" label={t('keys.recovery.patternRemove', { pattern })} size="sm" onClick={() => onChange(patterns.filter((_, other) => other !== at))} />
            </li>
          ))}
        </ol>
      ) : (
        <p class="settings-hint">{t('keys.recovery.patternsNone')}</p>
      )}
      <div class="admin-inline-form">
        <TextField
          label={t('keys.recovery.patternLabel')}
          value={text}
          onValue={(value) => {
            setText(value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              add();
            }
          }}
          error={error}
          maxLength={PATTERN_MAX + 1}
          autoComplete="off"
          autoCapitalize="none"
          spellcheck={false}
          size="sm"
          inputClass="admin-recovery-mono"
        />
        <Button size="sm" variant="secondary" icon="plus" onClick={add} disabled={!text.trim()}>
          {t('keys.recovery.add')}
        </Button>
      </div>
    </div>
  );
}

/** "ana, ben, cy and 4 more" */
function someNames(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(', ');
  return names.length > 5 ? t('keys.badge.andMore', { names: shown, count: names.length - 5 }) : shown;
}

function RulesGroup({ saved, onSaved }: Readonly<{ saved: ManagedRules; onSaved: (info: RecoveryInfo) => void }>) {
  const [domains, setDomains] = useState<readonly string[]>(saved.domains);
  const [people, setPeople] = useState<readonly string[]>(saved.people);
  const [patterns, setPatterns] = useState<readonly string[]>(saved.patterns);
  const [bad, setBad] = useState<number | null>(null);
  const [preview, setPreview] = useState<ManagedList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const draft: ManagedRules = { domains, people, patterns };

  // Any change makes the preview and the last outcome old news.
  const changed = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setPreview(null);
    setError(null);
    setDone(null);
    setBad(null);
  };

  const refused = (failure: unknown): string => {
    const code = codeOf(failure);
    if (code === 'bad_pattern') {
      const at = badPatternIndex(failure, patterns);
      setBad(at);
      return at === null ? t('keys.recovery.patternBad') : t('keys.recovery.error.bad_pattern', { n: at + 1 });
    }
    if (code === 'too_many' || code === 'malformed') return t(`keys.recovery.error.${code}`);
    return problem(failure);
  };

  const run = async <T,>(work: () => Promise<T>): Promise<T> => {
    setError(null);
    setDone(null);
    setBad(null);
    try {
      return await work();
    } catch (failure) {
      setError(refused(failure));
      throw failure;
    }
  };

  const showPreview = () => run(async () => setPreview(await previewRules(draft)));

  /** Whether to go on: asks first when saving would stop managing anyone (compared with the rules as last loaded). */
  const confirmUnmark = async (): Promise<boolean> => {
    if (!dropsRules(saved, draft)) return true;
    const [now, next] = await Promise.all([loadManaged(), previewRules(draft)]);
    setPreview(next);
    const complete = now.people.length >= now.total && next.people.length >= next.total;
    const staying = new Set(next.people.map((person) => person.user));
    const leaving = now.people.filter((person) => !staying.has(person.user)).map((person) => person.user);
    if (complete && !leaving.length) return true;
    return confirmDialog({
      title: t('keys.recovery.unmarkTitle', { count: complete ? leaving.length : Math.max(1, now.total - next.total) }),
      body: complete ? t('keys.recovery.unmarkBody', { names: someNames(leaving) }) : t('keys.recovery.unmarkSomeBody'),
      confirmLabel: t('keys.recovery.unmarkConfirm'),
      danger: true,
    });
  };

  const save = () =>
    run(async () => {
      if (!(await confirmUnmark())) return;
      const info = await saveRules(draft);
      setDomains(info.rules.domains);
      setPeople(info.rules.people);
      setPatterns(info.rules.patterns);
      markSaved();
      setDone(t('keys.recovery.saved', { count: info.counts.managed }));
      onSaved(info);
    });

  return (
    <SettingsGroup title={t('keys.recovery.rules.title')} hint={t('keys.recovery.rules.hint')}>
      <div class="admin-recovery-rules">
        <DomainChips domains={domains} onChange={changed(setDomains)} />
        <AccountChecks chosen={people} onChange={changed(setPeople)} />
        <PatternList patterns={patterns} bad={bad} onChange={changed(setPatterns)} />
      </div>
      <Outcome error={error} done={done} />
      <div class="settings-row admin-form-foot">
        <Button variant="secondary" icon="eye" onClick={showPreview} onError={() => undefined}>
          {t('keys.recovery.preview')}
        </Button>
        <Button variant="primary" icon="check" onClick={save} onError={() => undefined}>
          {t('keys.recovery.save')}
        </Button>
      </div>
      {preview ? (
        <div class="settings-row admin-recovery-preview" role="region" aria-label={t('keys.recovery.preview')}>
          <p class="admin-subtitle" role="status">
            {t('keys.recovery.previewTotal', { count: preview.total })}
          </p>
          {preview.people.length ? <PeopleTable people={preview.people} /> : null}
          {preview.total > preview.people.length ? <p class="settings-hint">{t('keys.recovery.previewSome', { shown: preview.people.length })}</p> : null}
        </div>
      ) : null}
    </SettingsGroup>
  );
}

// ---- who is managed ---------------------------------------------------------

/** GET …/people?q=, asked again a moment after the filter changes (and whenever `rev` does). */
function useManaged(filter: string, rev: number) {
  const [list, setList] = useState<ManagedList | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    const timer = setTimeout(
      () => {
        loadManaged(filter.trim()).then(
          (found) => live && setList(found),
          () => live && setFailed(true),
        );
      },
      filter ? FILTER_WAIT_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [filter, rev, retry]);
  return { list, failed, retry: () => setRetry((count) => count + 1) };
}

function StatusGroup({ counts, rev }: Readonly<{ counts: RecoveryInfo['counts']; rev: number }>) {
  const [filter, setFilter] = useState('');
  const { list, failed, retry } = useManaged(filter, rev);
  let body;
  if (failed) body = <ErrorState title={t('keys.recovery.status.failed')} onRetry={retry} />;
  else if (!list) body = <Skeleton lines={4} />;
  else if (!list.total && !filter.trim()) body = <p class="settings-hint">{t('keys.recovery.status.none')}</p>;
  else
    body = (
      <>
        {list.people.length ? <PeopleTable people={list.people} /> : <p class="settings-hint">{t('keys.admin.noMatch')}</p>}
        {list.total > list.people.length ? <p class="settings-hint">{t('keys.recovery.previewSome', { shown: list.people.length })}</p> : null}
      </>
    );
  return (
    <SettingsGroup title={t('keys.recovery.status.title')} hint={t('keys.recovery.status.hint')}>
      <div class="settings-row admin-pager">
        <p class="settings-hint">{t('keys.recovery.status.counts', { ...counts })}</p>
        <SearchField label={t('keys.recovery.status.filter')} placeholder={t('keys.recovery.status.filter')} value={filter} onValue={setFilter} size="sm" />
      </div>
      {body}
    </SettingsGroup>
  );
}

// ---- recover an account -----------------------------------------------------

type Phase =
  | { readonly step: 'pick' }
  | { readonly step: 'kit'; readonly user: string }
  | { readonly step: 'devices'; readonly user: string; readonly recovery: Recovery }
  | { readonly step: 'confirm'; readonly user: string; readonly recovery: Recovery; readonly device: PendingDevice }
  | { readonly step: 'done'; readonly user: string; readonly device: string };

function recoverText(failure: unknown, user: string): string {
  const code = codeOf(failure);
  if (code === 'kit_wrong') return t('keys.recovery.recover.kitWrong');
  if (code === 'no_lock') return t('keys.recovery.recover.noLock', { name: user });
  return e2eeErrorText(failure);
}

/** What the word check says (the same words as the person's own kit form). */
function kitStatus(check: WordCheck | null): { text: string; tone: 'muted' | 'error' | 'done' } | null {
  if (!check?.words.length) return null;
  const first = check.unknown[0];
  if (first !== undefined) return { text: t('keys.kitWords.unknown', { word: check.words[first] ?? '', n: first + 1 }), tone: 'error' };
  if (check.words.length > KIT_WORDS) return { text: t('keys.kitWords.tooMany', { count: check.words.length }), tone: 'error' };
  if (!check.complete) return { text: t('keys.kitWords.count', { count: check.words.length, of: KIT_WORDS }), tone: 'muted' };
  if (!check.valid) return { text: t('keys.kitWords.noFit'), tone: 'error' };
  return { text: t('keys.kitWords.ok'), tone: 'done' };
}

function useWordCheck(text: string, count: number): WordCheck | null {
  const [check, setCheck] = useState<WordCheck | null>(null);
  useEffect(() => {
    let live = true;
    checkWords(text, count).then(
      (found) => live && setCheck(found),
      () => live && setCheck(null),
    );
    return () => {
      live = false;
    };
  }, [text, count]);
  return check;
}

function PickAccount({ rev, onPick }: Readonly<{ rev: number; onPick: (user: string) => void }>) {
  const [filter, setFilter] = useState('');
  const [user, setUser] = useState('');
  const { list, failed, retry } = useManaged(filter, rev);
  if (failed) return <ErrorState title={t('keys.recovery.status.failed')} onRetry={retry} />;
  const found = list ? list.people.filter((person) => person.lock === 'protected') : null;
  const shown = found ? found.slice(0, PICK_SHOWN) : [];
  let note: string | null = null;
  if (found && !found.length) note = filter.trim() ? t('keys.recovery.recover.noMatch') : t('keys.recovery.recover.none');
  else if (found && found.length > shown.length) note = t('keys.recovery.recover.more', { count: found.length - shown.length });
  return (
    <div class="admin-recovery-step">
      <SearchField label={t('keys.recovery.recover.find')} placeholder={t('keys.recovery.recover.find')} value={filter} onValue={setFilter} size="sm" />
      {found ? null : <Skeleton lines={3} />}
      {shown.length ? (
        <RadioGroup
          label={t('keys.recovery.recover.account')}
          value={user}
          onChange={setUser}
          options={shown.map((person) => ({ value: person.user, label: person.user, ...(person.email ? { description: person.email } : {}) }))}
          class="admin-recovery-pick"
        />
      ) : null}
      {note ? <p class="settings-hint">{note}</p> : null}
      <div class="admin-form-foot">
        <Button variant="primary" iconRight="arrow-right" disabled={!shown.some((person) => person.user === user)} onClick={() => onPick(user)}>
          {t('keys.next')}
        </Button>
      </div>
    </div>
  );
}

function KitEntry({ user, lib, onOpen, onCancel }: Readonly<{ user: string; lib: E2EELib | null; onOpen: (kit: string) => Promise<void>; onCancel: () => void }>) {
  const [text, setText] = useState('');
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = useWordCheck(text, KIT_WORDS);
  const status = kitStatus(check);
  const open = async () => {
    setError(null);
    try {
      await onOpen(check?.words.join(' ') ?? text);
      setText('');
    } catch (failure) {
      setError(recoverText(failure, user));
      throw failure;
    }
  };
  return (
    <div class="admin-recovery-step">
      <TextArea
        label={t('keys.recovery.recover.kitLabel')}
        hint={t('keys.recovery.recover.kitHint')}
        value={text}
        onValue={(value) => {
          setText(value);
          setError(null);
        }}
        rows={4}
        autoComplete="off"
        autoCapitalize="none"
        spellcheck={false}
        class="keys-words-input"
      />
      {status ? (
        <p class={`keys-words-status is-${status.tone}`} aria-live="polite">
          {status.text}
        </p>
      ) : null}
      <div class="admin-form-foot">
        <Button variant="ghost" size="sm" icon="camera" aria-expanded={scanning} onClick={() => setScanning(!scanning)}>
          {scanning ? t('keys.recovery.recover.stopScan') : t('keys.recovery.recover.scanKit')}
        </Button>
      </div>
      {scanning ? (
        <QrScanner
          hint={t('keys.recovery.recover.scanKitHint')}
          onCode={(code) => {
            setScanning(false);
            setText(code);
          }}
        />
      ) : null}
      <Outcome error={error} />
      <div class="admin-form-foot">
        <Button variant="ghost" onClick={onCancel}>
          {t('keys.cancel')}
        </Button>
        <Button variant="primary" icon="lock-open" disabled={!lib || !check?.valid} onClick={open} onError={() => undefined}>
          {t('keys.recovery.recover.open', { name: user })}
        </Button>
      </div>
    </div>
  );
}

type Way = 'scan' | 'words';

function platformText(platform: string): string {
  if (platform === 'android') return t('keys.card.devices.android');
  return platform === 'web' ? t('keys.card.devices.browser') : platform;
}

function DeviceLine({ device }: Readonly<{ device: PendingDevice }>) {
  const asked = device.created ? ` · ${t('keys.card.approve.asked', { when: whenText(iso(device.created)) })}` : '';
  return (
    <div class="admin-recovery-device">
      <Icon name={device.platform === 'android' ? 'smartphone' : 'laptop'} size={24} />
      <div>
        <p class="admin-recovery-device-name">{device.name}</p>
        <p class="settings-hint">
          {platformText(device.platform)}
          {asked}
        </p>
      </div>
    </div>
  );
}

function FindDevice({ user, recovery, onFound, onAgain, onCancel }: Readonly<{ user: string; recovery: Recovery; onFound: (device: PendingDevice) => void; onAgain: () => Promise<void>; onCancel: () => void }>) {
  const [way, setWay] = useState<Way>('scan');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const check = useWordCheck(text, DEVICE_WORDS);
  const again = async () => {
    setError(null);
    try {
      await onAgain();
    } catch (failure) {
      setError(recoverText(failure, user));
      throw failure;
    }
  };
  const cancel = (
    <Button variant="ghost" onClick={onCancel}>
      {t('keys.cancel')}
    </Button>
  );

  if (!recovery.pending.length) {
    return (
      <div class="admin-recovery-step">
        <p class="settings-warning admin-warning" role="status">
          <Icon name="clock" size={16} />
          <span>
            <strong>{t('keys.recovery.recover.noPending', { name: user })}</strong> {t('keys.recovery.recover.noPendingHint')}
          </span>
        </p>
        <Outcome error={error} />
        <div class="admin-form-foot">
          {cancel}
          <Button variant="primary" icon="refresh" onClick={again} onError={() => undefined}>
            {t('keys.recovery.recover.checkAgain')}
          </Button>
        </div>
      </div>
    );
  }

  const find = (input: { qr?: string; words?: string[] }) => {
    setError(null);
    try {
      const device = recovery.find(input);
      if (device) onFound(device);
      else setError(t('keys.card.approve.notFound'));
    } catch (failure) {
      setError(e2eeErrorText(failure));
    }
  };
  let wordsNote: string | null = null;
  const unknown = check?.unknown[0];
  if (check && unknown !== undefined) wordsNote = t('keys.card.approve.unknownWord', { word: check.words[unknown] ?? '', n: unknown + 1 });
  else if (check && check.words.length > DEVICE_WORDS) wordsNote = t('keys.card.approve.tooMany');

  return (
    <div class="admin-recovery-step">
      <p class="admin-subtitle">{t('keys.recovery.recover.devices', { name: user })}</p>
      <ul class="admin-recovery-devices">
        {recovery.pending.map((device) => (
          <li key={device.id}>
            <DeviceLine device={device} />
          </li>
        ))}
      </ul>
      <p class="settings-hint">{t('keys.recovery.recover.findLead')}</p>
      <Tabs
        idBase="admin-recover"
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
        <TabPanel idBase="admin-recover" id="scan" active>
          <QrScanner
            hint={t('keys.card.approve.scanHint')}
            onCode={(code) => {
              if (code.startsWith(APPROVE_PREFIX)) find({ qr: code });
              else setError(t('keys.card.approve.notACode'));
            }}
          />
        </TabPanel>
      ) : (
        <TabPanel idBase="admin-recover" id="words" active>
          <form
            class="admin-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (check?.complete) find({ words: [...check.words] });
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
              error={wordsNote}
            />
            <div class="admin-form-foot">
              <Button variant="secondary" icon="search" disabled={!check?.complete} onClick={() => (check ? find({ words: [...check.words] }) : undefined)}>
                {t('keys.card.approve.find')}
              </Button>
            </div>
          </form>
        </TabPanel>
      )}
      <Outcome error={error} />
      <div class="admin-form-foot">{cancel}</div>
    </div>
  );
}

function ConfirmDevice({ user, device, onApprove, onBack }: Readonly<{ user: string; device: PendingDevice; onApprove: () => Promise<void>; onBack: () => void }>) {
  const [error, setError] = useState<string | null>(null);
  const approve = async () => {
    setError(null);
    try {
      await onApprove();
    } catch (failure) {
      setError(recoverText(failure, user));
      throw failure;
    }
  };
  return (
    <div class="admin-recovery-step">
      <p class="admin-subtitle">{t('keys.recovery.recover.isThis', { name: user })}</p>
      <DeviceLine device={device} />
      <p class="settings-warning admin-warning" role="note">
        <Icon name="warning" size={16} />
        <span>{t('keys.recovery.recover.onlyIf', { name: user })}</span>
      </p>
      <Outcome error={error} />
      <div class="admin-form-foot">
        <Button variant="ghost" icon="arrow-left" onClick={onBack}>
          {t('keys.back')}
        </Button>
        <Button variant="primary" icon="shield-check" onClick={approve} onError={() => undefined}>
          {t('keys.card.approve.confirm')}
        </Button>
      </div>
    </div>
  );
}

function RecoverGroup({ lib, ready, checked, hasKey, rev }: Readonly<{ lib: E2EELib | null; ready: boolean; checked: boolean; hasKey: boolean; rev: number }>) {
  const [phase, setPhase] = useState<Phase>({ step: 'pick' });
  // The kit's words while this account is open (to look for new devices again); gone when it closes.
  const kit = useRef('');
  const open = useRef<Recovery | null>(null);
  const close = () => {
    open.current?.close();
    open.current = null;
    kit.current = '';
  };
  // Leaving the page wipes the account's keys.
  useEffect(() => close, []);
  const reset = () => {
    close();
    setPhase({ step: 'pick' });
  };
  const openAccount = async (user: string, words: string) => {
    if (!lib) throw new Error('lib/e2ee not loaded');
    const recovery = await lib.openRecovery(user, words);
    open.current?.close();
    open.current = recovery;
    kit.current = words;
    setPhase({ step: 'devices', user, recovery });
  };

  let body;
  if (!hasKey) body = <p class="settings-hint">{t('keys.recovery.recover.needsKey')}</p>;
  else if (checked && !ready) body = <OwnKeysNote why="recover" />;
  else if (phase.step === 'pick') body = <PickAccount rev={rev} onPick={(user) => setPhase({ step: 'kit', user })} />;
  else if (phase.step === 'kit') body = <KitEntry user={phase.user} lib={lib} onOpen={(words) => openAccount(phase.user, words)} onCancel={reset} />;
  else if (phase.step === 'devices')
    body = (
      <FindDevice
        user={phase.user}
        recovery={phase.recovery}
        onFound={(device) => setPhase({ ...phase, step: 'confirm', device })}
        onAgain={() => openAccount(phase.user, kit.current)}
        onCancel={reset}
      />
    );
  else if (phase.step === 'confirm')
    body = (
      <ConfirmDevice
        user={phase.user}
        device={phase.device}
        onBack={() => setPhase({ step: 'devices', user: phase.user, recovery: phase.recovery })}
        onApprove={async () => {
          await phase.recovery.approve(phase.device);
          close();
          setPhase({ step: 'done', user: phase.user, device: phase.device.name });
        }}
      />
    );
  else
    body = (
      <div class="admin-recovery-step">
        <Outcome error={null} done={t('keys.recovery.recover.approved', { device: phase.device, name: phase.user })} />
        <p class="settings-hint">{t('keys.recovery.recover.approvedLead')}</p>
        <div class="admin-form-foot">
          <Button variant="secondary" icon="refresh" onClick={reset}>
            {t('keys.recovery.recover.another')}
          </Button>
        </div>
      </div>
    );

  return (
    <SettingsGroup title={t('keys.recovery.recover.title')} hint={t('keys.recovery.recover.hint')}>
      <div class="settings-row admin-recovery-recover">{body}</div>
    </SettingsGroup>
  );
}

// ---- the section ------------------------------------------------------------

export function RecoverySection({ initial }: RecoverySectionProps) {
  const [info, setInfo] = useState(initial);
  const [rev, setRev] = useState(0);
  const [lib, setLib] = useState<E2EELib | null>(null);
  // lib/e2ee says whether this admin's own encryption is on here (the key is signed with it, and recovering is device-signed).
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    loadE2EE().then(
      (loaded) => {
        setLib(() => loaded);
        setChecked(true);
      },
      () => setChecked(true),
    );
  }, []);
  const ready = lib?.e2ee.state.value === 'on';
  return (
    <>
      <KeyGroup info={info} ready={ready} checked={checked} />
      <RulesGroup
        saved={info.rules}
        onSaved={(next) => {
          setInfo(next);
          setRev((count) => count + 1);
        }}
      />
      <StatusGroup counts={info.counts} rev={rev} />
      <RecoverGroup lib={lib} ready={ready} checked={checked} hasKey={info.key !== null} rev={rev} />
    </>
  );
}
