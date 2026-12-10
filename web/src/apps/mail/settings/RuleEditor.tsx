// One mail rule: which mail (typed in the query language, with a live count of
// mail here that matches) and what to do with it, then optionally the same
// for mail already here.
import { useEffect, useMemo, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Dialog } from '@kit/dialog';
import { Check, Select, TextArea, TextField, type ChoiceOption } from '@kit/field';
import { QueryInput } from '@query';
import { getSetting, t } from '@shell';
import { colorFor } from '@kit/tokens';
import { saveSetting } from './rows';
import type { MailboxSet } from '../data/mailboxes';
import { flattenTree, mailboxName } from '../data/mailboxes';
import { saveRule, runOnExisting, type RunResult } from '../data/rules';
import { isAddress } from '../compose/model';
import { compileRule, EMPTY_ACTIONS, RULE_FIELD_DEFS, ruleFilter, ruleText, type CompiledRule, type Importance, type MailRule, type RuleActions, type RuleConditions, type RuleContext } from '../query/rules';
import { suggestMailValues } from '../query/suggest';
import { keywordFor } from '../pickers/TagPicker';
import type { MailTagDef } from './defs';
import { plural } from '../i18n';

export type RuleInput = Omit<MailRule, 'id'> & { readonly id?: string };

export interface Suggestion {
  readonly label: string;
  readonly query: string;
  readonly name: string;
}

export interface EditorResult {
  readonly id: string;
  readonly name: string;
  readonly run: RunResult | null;
}

type Removal = 'keep' | 'trash' | 'discard' | 'reject';

interface ActionDraft {
  moveTo: string;
  copyTo: string;
  markRead: boolean;
  star: boolean;
  /** Keep it out of Junk: into the Inbox (unless it goes elsewhere), marked not junk. */
  notJunk: boolean;
  tags: string[];
  importance: '' | Importance;
  forward: string;
  keepCopy: boolean;
  removal: Removal;
  rejectReason: string;
  reply: boolean;
  replySubject: string;
  replyText: string;
  stop: boolean;
}

const SEEN = '$seen';
const FLAGGED = '$flagged';
export const NOT_JUNK = '$notjunk';
const JUNK = '$junk';

export function ruleContext(): RuleContext {
  const tags = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  return {
    tag: (name) => tags.find((tag) => tag.name.toLowerCase() === name.toLowerCase())?.keyword ?? keywordFor(name),
    tagName: (keyword) => tags.find((tag) => tag.keyword === keyword)?.name ?? keyword,
  };
}

function removalOf(actions: RuleActions, moveTo: string, trash: string | null): Removal {
  if (actions.reject) return 'reject';
  if (actions.discard) return 'discard';
  return moveTo && moveTo === trash ? 'trash' : 'keep';
}

/** Where a rule moves mail: Trash for "delete", the chosen folder for "keep", nowhere otherwise. */
function targetOf(draft: ActionDraft, trash: string | null): string | null {
  if (draft.removal === 'trash') return trash;
  return draft.removal === 'keep' ? draft.moveTo : null;
}

const isEmpty = (conditions: RuleConditions | null) => !!conditions && !Object.keys(conditions.matchAll).length && !Object.keys(conditions.matchAny).length && !Object.keys(conditions.matchNone).length;

/** "12 messages here match", "Every message", or why there's no count. */
/** How much existing mail a rule matches: a number, unknown (null), or the count failed. */
type MatchCount = number | null | 'error';

function countLine(count: MatchCount, conditions: RuleConditions | null): string {
  if (count === 'error') return t('mail.rules.countFailed');
  if (count !== null) return plural('mail.rules.matchCount', count);
  return isEmpty(conditions) ? t('mail.rules.allMailHint') : '';
}

/** The folders the editor needs by role: Trash for "delete", the Inbox for "keep out of Junk". */
interface Roles {
  readonly trash: string | null;
  readonly inbox: string | null;
}

/** What the folder menu shows: nothing for Trash (that's "delete"), nor for the Inbox "keep out of Junk" implies. */
function shownMoveTo(moveTo: string, removal: Removal, notJunk: boolean, roles: Roles): string {
  if (removal === 'trash') return '';
  return notJunk && moveTo === roles.inbox ? '' : moveTo;
}

export function draftOf(actions: RuleActions, roles: Roles): ActionDraft {
  const moveTo = Object.keys(actions.moveTo)[0] ?? '';
  const keywords = Object.keys(actions.addKeywords);
  const removal = removalOf(actions, moveTo, roles.trash);
  const notJunk = keywords.includes(NOT_JUNK);
  return {
    moveTo: shownMoveTo(moveTo, removal, notJunk, roles),
    copyTo: Object.keys(actions.copyTo)[0] ?? '',
    markRead: keywords.includes(SEEN),
    star: keywords.includes(FLAGGED),
    notJunk,
    tags: keywords.filter((keyword) => keyword !== SEEN && keyword !== FLAGGED && keyword !== NOT_JUNK),
    importance: actions.setImportance ?? '',
    forward: Object.keys(actions.redirect?.addresses ?? {})[0] ?? '',
    keepCopy: actions.redirect?.keepCopy ?? true,
    removal,
    rejectReason: actions.reject?.reason ?? '',
    reply: !!actions.reply,
    replySubject: actions.reply?.subject ?? '',
    replyText: actions.reply?.textBody ?? '',
    stop: actions.stopProcessing,
  };
}

/** Keywords the rule takes off: as before, less Junk's own, which "keep out of Junk" adds back. */
function removedKeywords(base: RuleActions, notJunk: boolean): Record<string, true> {
  const out: Record<string, true> = Object.fromEntries(Object.keys(base.removeKeywords).filter((keyword) => keyword !== JUNK).map((keyword) => [keyword, true as const]));
  if (notJunk) out[JUNK] = true;
  return out;
}

export function actionsOf(draft: ActionDraft, base: RuleActions, roles: Roles): RuleActions {
  const notJunk = draft.notJunk && draft.removal === 'keep';
  const keywords = [...(draft.markRead ? [SEEN] : []), ...(draft.star ? [FLAGGED] : []), ...(notJunk ? [NOT_JUNK] : []), ...draft.tags];
  const target = targetOf(draft, roles.trash) || (notJunk ? roles.inbox : null);
  const forward = draft.forward.trim();
  return {
    ...base,
    addKeywords: Object.fromEntries(keywords.map((keyword) => [keyword, true as const])),
    removeKeywords: removedKeywords(base, notJunk),
    moveTo: target ? { [target]: true } : {},
    copyTo: draft.copyTo && draft.removal !== 'discard' && draft.removal !== 'reject' ? { [draft.copyTo]: true } : {},
    setImportance: draft.importance || null,
    redirect: forward ? { addresses: { [forward]: true }, keepCopy: draft.keepCopy } : null,
    discard: draft.removal === 'discard',
    reject: draft.removal === 'reject' ? { reason: draft.rejectReason.trim() } : null,
    reply: draft.reply ? { subject: draft.replySubject.trim(), textBody: draft.replyText, htmlBody: null, days: base.reply?.days ?? 7 } : null,
    stopProcessing: draft.stop || draft.removal === 'reject' || draft.removal === 'discard',
  };
}

/** Does the rule do anything? */
function hasAction(actions: RuleActions): boolean {
  return Object.keys(actions.addKeywords).length > 0 || Object.keys(actions.removeKeywords).length > 0 || actions.clearKeywords || !!actions.setImportance || !!actions.redirect || !!actions.reply || Object.keys(actions.copyTo).length > 0 || Object.keys(actions.moveTo).length > 0 || actions.discard || !!actions.reject;
}

export function folderChoices(set: MailboxSet | undefined, none: string): ChoiceOption<string>[] {
  const nodes = set ? flattenTree(set.tree) : [];
  return [{ value: '', label: none }, ...nodes.filter((node) => node.mailbox.role !== 'drafts').map((node) => ({ value: node.mailbox.id, label: `${' '.repeat(node.depth)}${mailboxName(node.mailbox)}` }))];
}

function useMatchCount(account: string, text: string, skip: readonly string[]): MatchCount {
  const [count, setCount] = useState<MatchCount>(null);
  useEffect(() => {
    const compiled = compileRule(text, ruleContext());
    const filter = compiled.conditions ? ruleFilter(compiled.conditions) : null;
    if (!filter || compiled.problems.length) {
      setCount(null);
      return undefined;
    }
    let alive = true;
    const timer = setTimeout(() => {
      getEngine()
        .jmap([['Email/query', { accountId: account, filter: { operator: 'AND', conditions: [filter, { inMailboxOtherThan: skip }] }, calculateTotal: true, limit: 0 }]])
        .then(([result]) => alive && setCount(typeof result?.total === 'number' ? result.total : null))
        .catch(() => alive && setCount('error'));
    }, 350);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [account, text]);
  return count;
}

/** Why the rule can't be saved yet, or null when it can. */
function saveProblem(compiled: CompiledRule, actions: RuleActions, forwardError: string | null, draft: ActionDraft, roles: Roles): string | null {
  if (!compiled.conditions || compiled.problems.length) return t('mail.rules.fixQuery');
  if (!hasAction(actions)) return t('mail.rules.noAction');
  if (forwardError) return forwardError;
  if (draft.removal === 'trash' && !roles.trash) return t('mail.error.noTrash');
  if (draft.notJunk && draft.removal === 'keep' && !draft.moveTo && !roles.inbox) return t('mail.error.noInbox');
  return null;
}

/** The folder "run on mail in a folder" means: the chosen one, else the first in the list. */
function runScopeFolder(runOn: 'all' | 'folder', runFolder: string, folders: readonly ChoiceOption<string>[]): string | null {
  if (runOn !== 'folder') return null;
  return runFolder || folders[1]?.value || null;
}

const failureText = (failure: unknown) => (failure instanceof Error ? failure.message : '');

export interface RuleEditorProps {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  readonly rule: RuleInput;
  /** Conditions as typed text, when they come as a search rather than a rule ("make a rule from this search"). */
  readonly text?: string;
  readonly suggestions?: readonly Suggestion[];
  readonly onDone: (result: EditorResult | null) => void;
}

export function RuleEditor({ account, set, rule, text: typed, suggestions = [], onDone }: RuleEditorProps) {
  const ctx = useMemo(ruleContext, []);
  const roles: Roles = { trash: set?.byRole.get('trash')?.id ?? null, inbox: set?.byRole.get('inbox')?.id ?? null };
  const trash = roles.trash;
  const skip = ['trash', 'junk', 'drafts', 'sent'].map((role) => set?.byRole.get(role)?.id).filter((id): id is string => !!id);
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(rule.name);
  const [text, setText] = useState(() => typed ?? ruleText(rule.conditions, ctx));
  const [draft, setDraft] = useState<ActionDraft>(() => draftOf(rule.actions, roles));
  const [enabled, setEnabled] = useState(rule.isEnabled);
  const [runOn, setRunOn] = useState<'new' | 'all' | 'folder'>('new');
  const [runFolder, setRunFolder] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const known = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  // Keywords a template or an import set that have no tag yet show by name too.
  const extra = draft.tags.filter((keyword) => !known.some((tag) => tag.keyword === keyword)).map((keyword): MailTagDef => ({ keyword, name: keyword.replaceAll('_', ' '), color: 'neutral' }));
  const tags = [...known, ...extra];
  const compiled = compileRule(text, ctx);
  const count = useMatchCount(account, text, skip);
  const folders = folderChoices(set, t('mail.rules.noFolder'));
  const patch = (part: Partial<ActionDraft>) => setDraft((now) => ({ ...now, ...part }));
  const forwardError = draft.forward.trim() && !isAddress(draft.forward.trim()) ? t('mail.settings.badAddress') : null;
  const problems = compiled.problems.map((problem) => t('mail.rules.problem', { what: problem.field ? `${problem.field}:${problem.value}` : problem.value }));
  const close = (result: EditorResult | null) => {
    setOpen(false);
    onDone(result);
  };

  const save = async () => {
    const actions = actionsOf(draft, rule.actions, roles);
    const problem = saveProblem(compiled, actions, forwardError, draft, roles);
    setError(problem);
    if (problem || !compiled.conditions) return;
    const finalName = name.trim() || text.trim() || t('mail.rules.allMail');
    setSaving(true);
    try {
      const saved: RuleInput = { ...rule, name: finalName, isEnabled: enabled, conditions: compiled.conditions, actions };
      const id = await saveRule(account, saved);
      const missing = extra.filter((tag) => draft.tags.includes(tag.keyword));
      if (missing.length) await saveSetting('mail.tags', [...known, ...missing.map((tag) => ({ ...tag, color: colorFor(tag.keyword), show: 'show' as const }))]);
      const run: RunResult | null = runOn === 'new' ? null : await runOnExisting(account, { ...saved, id }, { folder: runScopeFolder(runOn, runFolder, folders), skip, trash }, t('mail.rules.runLabel', { name: finalName }));
      close({ id, name: finalName, run });
    } catch (failure) {
      setError(t('mail.rules.saveFailed', { reason: failureText(failure) }));
    } finally {
      setSaving(false);
    }
  };

  const countText = countLine(count, compiled.conditions);

  return (
    <Dialog
      open={open}
      onClose={() => close(null)}
      title={rule.id ? t('mail.rules.editTitle') : t('mail.rules.newTitle')}
      size="lg"
      dismissable={false}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(null)}>
            {t('mail.settings.cancel')}
          </Button>
          <Button variant="primary" busy={saving} disabled={saving || !!forwardError || problems.length > 0} onClick={() => void save()}>
            {t('mail.rules.save')}
          </Button>
        </>
      }
    >
      <div class="mail-rule-editor">
        <TextField label={t('mail.rules.name')} value={name} placeholder={text || t('mail.rules.namePlaceholder')} onValue={setName} />
        <div class="mail-rule-query">
          <span class="mail-settings-label">{t('mail.rules.when')}</span>
          {suggestions.length ? (
            <div class="mail-rule-suggestions" role="group" aria-label={t('mail.rules.suggestions')}>
              {suggestions.map((suggestion) => (
                <Chip
                  key={suggestion.query}
                  label={suggestion.label}
                  selected={text === suggestion.query}
                  onClick={() => {
                    setText(suggestion.query);
                    if (!name.trim() || suggestions.some((item) => item.name === name)) setName(suggestion.name);
                  }}
                />
              ))}
            </div>
          ) : null}
          <QueryInput label={t('mail.rules.queryLabel')} placeholder={t('mail.rules.queryPlaceholder')} value={text} onValue={setText} onSubmit={setText} fields={RULE_FIELD_DEFS} suggest={suggestMailValues} />
          {problems.length ? (
            <ul class="mail-settings-error" role="alert">
              {problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : (
            <p class="mail-settings-hint" aria-live="polite">
              {countText}
            </p>
          )}
          <p class="mail-settings-hint mail-rule-query-help">{t('mail.rules.queryHelp')}</p>
        </div>
        <fieldset class="mail-rule-actions">
          <legend class="mail-settings-label">{t('mail.rules.then')}</legend>
          <div class="mail-rule-grid">
            <Select label={t('mail.rules.moveTo')} options={folders} value={draft.removal === 'keep' ? draft.moveTo : ''} onChange={(moveTo) => patch({ moveTo, removal: 'keep' })} />
            <Select label={t('mail.rules.copyTo')} options={folders} value={draft.copyTo} onChange={(copyTo) => patch({ copyTo })} />
          </div>
          <div class="mail-rule-checks">
            <Check label={t('mail.rules.markRead')} checked={draft.markRead} onChange={(markRead) => patch({ markRead })} />
            <Check label={t('mail.rules.star')} checked={draft.star} onChange={(star) => patch({ star })} />
            <Check label={t('mail.rules.notJunk')} description={t('mail.rules.notJunkHint')} checked={draft.notJunk && draft.removal === 'keep'} disabled={draft.removal !== 'keep'} onChange={(notJunk) => patch({ notJunk })} />
          </div>
          {tags.length ? (
            <fieldset class="mail-rule-tags">
              <legend class="mail-settings-label">{t('mail.rules.tags')}</legend>
              {tags.map((tag) => (
                <Check key={tag.keyword} label={tag.name} checked={draft.tags.includes(tag.keyword)} onChange={(on) => patch({ tags: on ? [...draft.tags, tag.keyword] : draft.tags.filter((item) => item !== tag.keyword) })} />
              ))}
            </fieldset>
          ) : null}
          <div class="mail-rule-grid">
            <Select<'' | Importance>
              label={t('mail.rules.importance')}
              options={[
                { value: '', label: t('mail.rules.importanceSame') },
                { value: 'high', label: t('mail.rules.importanceHigh') },
                { value: 'normal', label: t('mail.rules.importanceNormal') },
                { value: 'low', label: t('mail.rules.importanceLow') },
              ]}
              value={draft.importance}
              onChange={(importance) => patch({ importance })}
            />
            <Select<Removal>
              label={t('mail.rules.removal')}
              options={[
                { value: 'keep', label: t('mail.rules.removalKeep') },
                { value: 'trash', label: t('mail.rules.removalTrash') },
                { value: 'discard', label: t('mail.rules.removalDiscard'), description: t('mail.rules.removalDiscardHint') },
                { value: 'reject', label: t('mail.rules.removalReject'), description: t('mail.rules.removalRejectHint') },
              ]}
              value={draft.removal}
              onChange={(removal) => patch({ removal })}
            />
          </div>
          {draft.removal === 'reject' ? <TextField label={t('mail.rules.rejectReason')} value={draft.rejectReason} onValue={(rejectReason) => patch({ rejectReason })} /> : null}
          <div class="mail-rule-grid">
            <TextField type="email" label={t('mail.rules.forward')} hint={t('mail.rules.forwardHint')} value={draft.forward} error={forwardError} onValue={(forward) => patch({ forward })} />
            <Check label={t('mail.rules.keepCopy')} checked={draft.keepCopy} disabled={!draft.forward.trim()} onChange={(keepCopy) => patch({ keepCopy })} />
          </div>
          <Check label={t('mail.rules.reply')} checked={draft.reply} onChange={(reply) => patch({ reply })} />
          {draft.reply ? (
            <div class="mail-rule-reply">
              <TextField label={t('mail.rules.replySubject')} value={draft.replySubject} onValue={(replySubject) => patch({ replySubject })} />
              <TextArea label={t('mail.rules.replyText')} value={draft.replyText} rows={4} onValue={(replyText) => patch({ replyText })} />
            </div>
          ) : null}
          <Check label={t('mail.rules.stop')} description={t('mail.rules.stopHint')} checked={draft.stop || draft.removal === 'discard' || draft.removal === 'reject'} disabled={draft.removal === 'discard' || draft.removal === 'reject'} onChange={(stop) => patch({ stop })} />
        </fieldset>
        <div class="mail-rule-grid">
          <Select<'new' | 'all' | 'folder'>
            label={t('mail.rules.runOn')}
            options={[
              { value: 'new', label: t('mail.rules.runNew') },
              { value: 'all', label: t('mail.rules.runAll'), description: t('mail.rules.runAllHint') },
              { value: 'folder', label: t('mail.rules.runFolder') },
            ]}
            value={runOn}
            onChange={setRunOn}
          />
          {runOn === 'folder' ? <Select label={t('mail.rules.runFolderPick')} options={folders.slice(1)} value={runFolder || (folders[1]?.value ?? '')} onChange={setRunFolder} /> : null}
        </div>
        <Check variant="switch" label={t('mail.rules.enabled')} checked={enabled} onChange={setEnabled} />
        {error ? (
          <p class="mail-settings-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

export function blankRule(position: number): RuleInput {
  return { name: '', isEnabled: true, position, conditions: { matchAll: {}, matchAny: {}, matchNone: {} }, actions: EMPTY_ACTIONS };
}
