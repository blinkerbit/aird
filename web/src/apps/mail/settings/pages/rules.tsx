// Mail rules: the list in the order they run, with an on/off switch, how much
// mail each matches now, and Edit, Duplicate, Run now, Export and Delete (with
// undo). New rules start blank, from a template, from a message ("Filter mail
// like this", ?like=<account>:<id>) or from a search ("make a rule from this
// search", ?new=<query>). When another app's Sieve script is active, the list
// is read only until its filters are brought over (data/sieve).
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog, promptDialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { getSetting, navigate, t } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { createFolder } from '../../data/folders';
import { mailboxName, mailboxPath, type MailboxSet } from '../../data/mailboxes';
import { activeClientScript, countMatches, createRules, deleteRules, managedScript, readRules, reorderRules, rulesByAccount, runOnExisting, saveRule, scriptText, type ClientScript } from '../../data/rules';
import { importSieve } from '../../data/sieve';
import { whereOf } from '../../data/types';
import { isAddress } from '../../compose/model';
import { compileRule, EMPTY_ACTIONS, EMPTY_CONDITIONS, ruleText, type MailRule, type RuleActions, type RuleCondition } from '../../query/rules';
import { ask } from '../../pickers/host';
import { mailboxSets } from '../../state/context';
import { plural } from '../../i18n';
import type { MailTagDef } from '../defs';
import { keywordFor } from '../../pickers/TagPicker';
import { blankRule, folderChoices, NOT_JUNK, RuleEditor, ruleContext, type EditorResult, type RuleInput, type Suggestion } from '../RuleEditor';
import { SettingsGroup } from '../rows';
import { parseEntries } from './senders';

/** "Mark as read", "Star", "Keep out of Junk" or "Tag Bills". */
function keywordAction(keyword: string, tags: readonly MailTagDef[]): string {
  if (keyword === '$seen') return t('mail.rules.does.read');
  if (keyword === '$flagged') return t('mail.rules.does.star');
  if (keyword === NOT_JUNK) return t('mail.rules.does.notJunk');
  return t('mail.rules.does.tag', { tag: tags.find((tag) => tag.keyword === keyword)?.name ?? keyword });
}

function forwardAction(redirect: RuleActions['redirect']): string | null {
  const to = Object.keys(redirect?.addresses ?? {});
  if (!to.length) return null;
  return t(redirect?.keepCopy ? 'mail.rules.does.forwardCopy' : 'mail.rules.does.forward', { to: to.join(', ') });
}

/** What a rule does, in a few words each. */
export function describeActions(actions: RuleActions, set: MailboxSet | undefined): string[] {
  const tags = getSetting<readonly MailTagDef[]>('mail.tags') ?? [];
  const folder = (id: string) => mailboxName(set?.byId.get(id)) || t('mail.rules.unknownFolder');
  const out: string[] = [];
  const trash = set?.byRole.get('trash')?.id;
  // Keeping mail out of Junk puts it in the Inbox: that move goes without saying.
  const implied = actions.addKeywords[NOT_JUNK] ? set?.byRole.get('inbox')?.id : undefined;
  for (const id of Object.keys(actions.moveTo)) {
    if (id !== implied) out.push(id === trash ? t('mail.rules.does.trash') : t('mail.rules.does.move', { folder: folder(id) }));
  }
  for (const id of Object.keys(actions.copyTo)) out.push(t('mail.rules.does.copy', { folder: folder(id) }));
  for (const keyword of Object.keys(actions.addKeywords)) out.push(keywordAction(keyword, tags));
  if (actions.setImportance) out.push(t(`mail.rules.does.importance.${actions.setImportance}`));
  const forward = forwardAction(actions.redirect);
  if (forward) out.push(forward);
  if (actions.reply) out.push(t('mail.rules.does.reply'));
  if (actions.discard) out.push(t('mail.rules.does.discard'));
  if (actions.reject) out.push(t('mail.rules.does.reject'));
  if (actions.stopProcessing) out.push(t('mail.rules.does.stop'));
  return out;
}

const skipFolders = (set: MailboxSet | undefined) => ['trash', 'junk', 'drafts', 'sent'].map((role) => set?.byRole.get(role)?.id).filter((id): id is string => !!id);

/** Where a template starts: the account, its folders, and where the new rule goes in the list. */
export interface TemplateContext {
  readonly account: string;
  readonly set: MailboxSet | undefined;
  readonly position: number;
}

/** A template's rule, and how to take back what picking it made (a folder) if the rule isn't saved. */
export interface TemplateStart {
  readonly rule: RuleInput;
  readonly undo?: () => void;
}

interface Template {
  readonly id: string;
  readonly label: string;
  /** The rule to start from; null when the person cancelled a question it asked. */
  readonly start: (ctx: TemplateContext) => Promise<TemplateStart | null>;
}

const folderNamed = (set: MailboxSet | undefined, name: string) => set?.list.find((box) => (box.name ?? '').toLowerCase() === name.toLowerCase())?.id;

/** A top-level folder by name, made when there is none; `made` says whether it is new. */
export async function ensureFolder(account: string, set: MailboxSet | undefined, name: string): Promise<{ id: string; made: boolean }> {
  const existing = folderNamed(set, name);
  if (existing) return { id: existing, made: false };
  const [outcome] = await createFolder(account, name, null, t('mail.folder.created', { name })).done;
  const id = outcome?.created.folder;
  if (!id) throw new Error('no folder');
  return { id, made: true };
}

/** Take back a folder a template made (it is still empty). */
function dropFolder(account: string, id: string): void {
  getEngine().change({ ...whereOf(account, 'Mailbox'), destroy: [id], label: t('mail.rules.template.folderRemoved') });
}

/** A template that files mail into a folder it makes when missing. */
async function intoFolder(ctx: TemplateContext, folderName: string, build: (folder: string) => RuleInput): Promise<TemplateStart> {
  const { id, made } = await ensureFolder(ctx.account, ctx.set, folderName);
  return { rule: build(id), ...(made ? { undo: () => dropFolder(ctx.account, id) } : {}) };
}

const fromCondition = (entry: string): RuleCondition =>
  entry.startsWith('@') ? { '@type': 'From', operator: 'domain', values: { [entry.slice(1)]: true } } : { '@type': 'From', operator: 'is', values: { [entry]: true } };

/** Ask for addresses and @domains; null when cancelled. */
async function askSenders(title: string, body: string): Promise<string[] | null> {
  const text = await promptDialog({
    title,
    label: t('mail.senders.entries'),
    body,
    placeholder: 'name@example.com, @school.example',
    confirmLabel: t('mail.rules.template.next'),
    validate: (value) => {
      const { good, bad } = parseEntries(value);
      if (bad.length) return t('mail.senders.badEntries', { list: bad.join(', ') });
      return good.length ? null : t('mail.senders.nothing');
    },
  });
  return text === null ? null : parseEntries(text).good;
}

export function templates(): Template[] {
  const parse = (text: string) => compileRule(text, ruleContext()).conditions ?? blankRule(0).conditions;
  const actions = (part: Partial<RuleActions>): RuleActions => ({ ...EMPTY_ACTIONS, ...part });
  return [
    {
      id: 'newsletters',
      label: t('mail.rules.template.newslettersLabel'),
      start: (ctx) =>
        intoFolder(ctx, t('mail.rules.template.readLater'), (folder) => ({ ...blankRule(ctx.position), name: t('mail.rules.template.newsletters'), conditions: parse('list:*'), actions: actions({ moveTo: { [folder]: true } }) })),
    },
    {
      id: 'bills',
      label: t('mail.rules.template.billsLabel'),
      start: (ctx) =>
        Promise.resolve({
          rule: {
            ...blankRule(ctx.position),
            name: t('mail.rules.template.bills'),
            conditions: parse('(subject:invoice OR subject:bill OR subject:"payment due" OR subject:receipt)'),
            actions: actions({ addKeywords: { [keywordFor(t('mail.rules.template.billsTag'))]: true, $flagged: true } }),
          },
        }),
    },
    {
      id: 'kids',
      label: t('mail.rules.template.kids'),
      start: async (ctx) => {
        const allowed = await askSenders(t('mail.rules.template.kids'), t('mail.rules.template.kidsAsk'));
        if (!allowed) return null;
        const none = Object.fromEntries(allowed.map((entry, index) => [String(index), fromCondition(entry)]));
        return intoFolder(ctx, t('mail.rules.template.kidsFolder'), (folder) => ({
          ...blankRule(ctx.position),
          name: t('mail.rules.template.kids'),
          conditions: { ...EMPTY_CONDITIONS, matchNone: none },
          actions: actions({ moveTo: { [folder]: true }, stopProcessing: true }),
        }));
      },
    },
    {
      id: 'accountant',
      label: t('mail.rules.template.accountant'),
      start: async (ctx) => {
        const address = await promptDialog({
          title: t('mail.rules.template.accountant'),
          label: t('mail.rules.template.accountantAddress'),
          placeholder: 'accounts@example.com',
          confirmLabel: t('mail.rules.template.next'),
          validate: (value) => (isAddress(value.trim()) ? null : t('mail.settings.badAddress')),
        });
        if (address === null) return null;
        return {
          rule: { ...blankRule(ctx.position), name: t('mail.rules.template.accountant'), conditions: parse('subject:invoice has:attachment'), actions: actions({ redirect: { addresses: { [address.trim()]: true }, keepCopy: true } }) },
        };
      },
    },
  ];
}

interface ExportFile {
  readonly kind: 'aird.mail.rules';
  readonly version: 1;
  readonly rules: readonly (Omit<MailRule, 'id' | 'position'> & { readonly folders: Readonly<Record<string, string>> })[];
}

/** A saved rule as something to save again (a new rule: the server gives it a new id). */
const inputOf = (rule: MailRule): RuleInput => ({ name: rule.name, isEnabled: rule.isEnabled, position: rule.position, conditions: rule.conditions, actions: rule.actions });

/** The id in a List-Id header: "Weekly news <news.example.com>" gives "news.example.com". */
function listIdOf(header: string): string {
  const open = header.lastIndexOf('<');
  const close = header.indexOf('>', open + 1);
  return open >= 0 && close > open + 1 ? header.slice(open + 1, close) : header;
}

/** The export file for these rules: each folder they file into goes with its path, so another account finds its own. */
export function rulesFile(rules: readonly MailRule[], set: MailboxSet | undefined): ExportFile {
  const pathOf = (id: string) => {
    const box = set?.byId.get(id);
    return box && set ? mailboxPath(box, set.byId) : '';
  };
  return {
    kind: 'aird.mail.rules',
    version: 1,
    rules: rules.map((rule) => {
      const ids = [...Object.keys(rule.actions.moveTo), ...Object.keys(rule.actions.copyTo)];
      return { name: rule.name, isEnabled: rule.isEnabled, conditions: rule.conditions, actions: rule.actions, folders: Object.fromEntries(ids.map((id) => [id, pathOf(id)])) };
    }),
  };
}

function exportRules(rules: readonly MailRule[], set: MailboxSet | undefined): void {
  const file = rulesFile(rules, set);
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = rules.length === 1 ? `${(rules[0]?.name ?? 'rule').replace(/[^\w.-]+/g, '-')}.rules.json` : 'mail-rules.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type FileRule = ExportFile['rules'][number];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The rules in an export file. The file comes from anywhere: entries that aren't rules are left out. */
function fileRules(text: string): FileRule[] {
  const file: unknown = JSON.parse(text);
  if (!isObject(file) || file.kind !== 'aird.mail.rules' || !Array.isArray(file.rules)) throw new Error('format');
  return (file.rules as unknown[]).filter((rule): rule is FileRule => isObject(rule) && isObject(rule.conditions) && isObject(rule.actions));
}

/** Rules from an export file, with folders matched by path in this account; unknown folders are dropped. */
export function rulesFromFile(text: string, set: MailboxSet | undefined, start: number): { rules: RuleInput[]; missing: string[] } {
  const entries = fileRules(text);
  const byPath = new Map((set?.list ?? []).map((box) => [mailboxPath(box, set?.byId ?? new Map()).toLowerCase(), box.id]));
  const missing: string[] = [];
  const mapBoxes = (boxes: Readonly<Record<string, true>>, folders: Readonly<Record<string, string>>) => {
    const out: Record<string, true> = {};
    for (const id of Object.keys(boxes)) {
      const path = folders[id] ?? '';
      const found = byPath.get(path.toLowerCase());
      if (found) out[found] = true;
      else missing.push(path || id);
    }
    return out;
  };
  const rules = entries.map((rule, index): RuleInput => {
    const folders = isObject(rule.folders) ? rule.folders : {};
    const actions: RuleActions = { ...EMPTY_ACTIONS, ...rule.actions };
    return {
      name: typeof rule.name === 'string' ? rule.name : '',
      isEnabled: rule.isEnabled !== false,
      position: start + index,
      conditions: { ...EMPTY_CONDITIONS, ...rule.conditions },
      actions: { ...actions, moveTo: mapBoxes(actions.moveTo, folders), copyTo: mapBoxes(actions.copyTo, folders) },
    };
  });
  return { rules, missing };
}

/** A Sieve script, read only (another app's, or the one Stalwart writes from the rules). */
function ScriptDialog({ title, note, text, onDone }: Readonly<{ title: string; note: string; text: string; onDone: (value: null) => void }>) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      size="lg"
      title={title}
      description={note}
      onClose={() => {
        setOpen(false);
        onDone(null);
      }}
    >
      <pre class="mail-source-text" tabIndex={0} aria-label={title}>
        {text}
      </pre>
    </Dialog>
  );
}

function ImportPreview({ rules, skipped, set, onDone }: Readonly<{ rules: readonly RuleInput[]; skipped: readonly string[]; set: MailboxSet | undefined; onDone: (ok: boolean | null) => void }>) {
  const [open, setOpen] = useState(true);
  const close = (ok: boolean | null) => {
    setOpen(false);
    onDone(ok);
  };
  const ctx = ruleContext();
  return (
    <Dialog
      open={open}
      size="lg"
      title={t('mail.rules.importTitle')}
      description={t('mail.rules.importBody')}
      onClose={() => close(null)}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(null)}>
            {t('mail.settings.cancel')}
          </Button>
          <Button variant="primary" disabled={!rules.length} onClick={() => close(true)}>
            {plural('mail.rules.importConfirm', rules.length)}
          </Button>
        </>
      }
    >
      {rules.length ? (
        <ol class="mail-settings-list">
          {rules.map((rule, index) => (
            <li key={index} class="mail-settings-item mail-rule-preview">
              <span class="mail-settings-item-main">
                <code>{ruleText(rule.conditions, ctx) || t('mail.rules.allMail')}</code>
                <span class="mail-settings-item-sub">{describeActions(rule.actions, set).join(' · ')}</span>
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p class="mail-settings-hint">{t('mail.rules.importNothing')}</p>
      )}
      {skipped.length ? (
        <div class="mail-settings-warning" role="note">
          <Icon name="warning" size={16} />
          <span>{t('mail.rules.importSkipped', { list: skipped.slice(0, 12).join(', ') })}</span>
        </div>
      ) : null}
    </Dialog>
  );
}

function RunDialog({ rule, set, onDone }: Readonly<{ rule: MailRule; set: MailboxSet | undefined; onDone: (folder: string | false | null) => void }>) {
  const [open, setOpen] = useState(true);
  const [scope, setScope] = useState<'all' | 'folder'>('all');
  const folders = folderChoices(set, '').slice(1);
  const [folder, setFolder] = useState(folders[0]?.value ?? '');
  const close = (value: string | false | null) => {
    setOpen(false);
    onDone(value);
  };
  return (
    <Dialog
      open={open}
      size="sm"
      title={t('mail.rules.runTitle', { name: rule.name })}
      description={t('mail.rules.runBody')}
      onClose={() => close(null)}
      footer={
        <>
          <Button variant="ghost" onClick={() => close(null)}>
            {t('mail.settings.cancel')}
          </Button>
          <Button variant="primary" onClick={() => close(scope === 'all' ? false : folder)}>
            {t('mail.rules.runNow')}
          </Button>
        </>
      }
    >
      <Select<'all' | 'folder'>
        label={t('mail.rules.runOn')}
        options={[
          { value: 'all', label: t('mail.rules.runAll'), description: t('mail.rules.runAllHint') },
          { value: 'folder', label: t('mail.rules.runFolder') },
        ]}
        value={scope}
        onChange={setScope}
      />
      {scope === 'folder' ? <Select label={t('mail.rules.runFolderPick')} options={folders} value={folder} onChange={setFolder} /> : null}
    </Dialog>
  );
}

/** A rule's match count for the list: nothing yet, unknown (it can't be searched for), or the number. */
function countLabel(count: number | null | undefined): string {
  if (count === undefined) return '';
  return count === null ? t('mail.rules.countUnknown') : plural('mail.rules.matchCountShort', count);
}

function announceRun(result: { matched: number; changed: number; done: { undo: () => void } | null }, name: string): void {
  if (!result.changed) {
    toast({ message: result.matched ? t('mail.rules.ranNothingToDo', { name }) : t('mail.rules.ranNoMatch', { name }), tone: 'info' });
    return;
  }
  const done = result.done;
  toast({ message: plural('mail.rules.ran', result.changed, { name }), tone: 'success', ...(done ? { undo: () => done.undo() } : {}) });
}

async function quickSuggestions(like: string): Promise<{ account: string; suggestions: Suggestion[] } | null> {
  const at = like.indexOf(':');
  if (at < 0) return null;
  const account = like.slice(0, at);
  const id = like.slice(at + 1);
  const [result] = await getEngine().jmap([['Email/get', { accountId: account, ids: [id], properties: ['from', 'subject', 'header:List-Id:asText'] }]]);
  const email = (result?.list as readonly { from?: readonly { name?: string | null; email: string }[] | null; subject?: string | null; 'header:List-Id:asText'?: string | null }[] | undefined)?.[0];
  if (!email) return null;
  const sender = email.from?.[0];
  const out: Suggestion[] = [];
  if (sender?.email) {
    const who = sender.name || sender.email;
    out.push({ label: t('mail.rules.likeSender', { who }), query: `from:${sender.email}`, name: t('mail.rules.likeSenderName', { who }) });
    const domain = sender.email.split('@')[1];
    if (domain) out.push({ label: t('mail.rules.likeDomain', { domain }), query: `from:@${domain}`, name: t('mail.rules.likeDomainName', { domain }) });
  }
  const list = email['header:List-Id:asText']?.trim();
  if (list) {
    const id2 = listIdOf(list);
    out.push({ label: t('mail.rules.likeList', { list: id2 }), query: `list:"${id2}"`, name: t('mail.rules.likeListName', { list: id2 }) });
  }
  if (email.subject?.trim()) out.push({ label: t('mail.rules.likeSubject', { subject: email.subject.trim() }), query: `subject:"${email.subject.trim().replaceAll('"', '')}"`, name: email.subject.trim() });
  return { account, suggestions: out };
}

/** A rule row's classes: dragged, switched off, or where a dragged rule would land (before or after it). */
function ruleRowClass(rule: MailRule, index: number, rules: readonly MailRule[], dragging: string | null, over: string | null): string {
  const classes = ['mail-rule-row'];
  if (dragging === rule.id) classes.push('is-dragging');
  if (!rule.isEnabled) classes.push('is-off');
  if (dragging && over === rule.id && dragging !== rule.id) {
    const from = rules.findIndex((item) => item.id === dragging);
    classes.push(from > index ? 'is-drop-before' : 'is-drop-after');
  }
  return classes.join(' ');
}

export function RulesPage({ accounts, query }: Readonly<{ accounts: readonly MailAccount[]; query: Readonly<Record<string, string>> }>) {
  const ruleAccounts = accounts.filter((account) => !account.isReadOnly && account.isPersonal);
  const [account, setAccount] = useState(() => ruleAccounts.find((item) => item.isPrimary)?.id ?? ruleAccounts[0]?.id ?? '');
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [script, setScript] = useState<ClientScript | null>(null);
  const [counts, setCounts] = useState<ReadonlyMap<string, number | null>>(new Map());
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rules = rulesByAccount.value.get(account) ?? [];
  const set = mailboxSets.value.get(account);
  const readOnly = !!script;

  const load = async () => {
    if (!account) return;
    setStatus('loading');
    try {
      const [list, active] = await Promise.all([readRules(account), activeClientScript(account).catch(() => null)]);
      setScript(active);
      setStatus('ready');
      countMatches(account, list, skipFolders(mailboxSets.peek().get(account)))
        .then(setCounts)
        .catch(() => setCounts(new Map()));
    } catch {
      setStatus('error');
    }
  };
  useEffect(() => void load(), [account]);

  const recount = (list: readonly MailRule[]) => {
    countMatches(account, list, skipFolders(set))
      .then(setCounts)
      .catch(() => undefined);
  };

  /** Open the editor; true when the rule was saved. */
  const edit = async (rule: RuleInput, options: { suggestions?: readonly Suggestion[]; account?: string; text?: string } = {}): Promise<boolean> => {
    const forAccount = options.account ?? account;
    // The folders are read as the dialog renders, so one a template just made shows up in it.
    const result = await ask<EditorResult>((done) => <RuleEditor account={forAccount} set={mailboxSets.value.get(forAccount)} rule={rule} text={options.text} suggestions={options.suggestions ?? []} onDone={done} />);
    if (!result) return false;
    toast({ message: t(rule.id ? 'mail.rules.saved' : 'mail.rules.created', { name: result.name }), tone: 'success' });
    if (result.run) announceRun(result.run, result.name);
    recount(rulesByAccount.peek().get(forAccount) ?? []);
    return true;
  };

  /** Saving a rule while another app's filters run would switch those off: say why it can't open instead. */
  const blocked = () => {
    if (!readOnly) return false;
    toast({ message: t('mail.rules.readOnlyNow', { name: script?.name || t('mail.rules.otherAppUnnamed') }), tone: 'warning' });
    return true;
  };

  // "Filter mail like this" from a message: /mail/settings/rules?like=<account>:<id>
  useEffect(() => {
    const like = query.like;
    if (!like || status !== 'ready') return;
    navigate('/mail/settings/rules', { replace: true });
    if (blocked()) return;
    void quickSuggestions(like).then((found) => {
      if (!found) return;
      const first = found.suggestions[0];
      const rule = { ...blankRule(rules.length), name: first?.name ?? '', conditions: first ? (compileRule(first.query, ruleContext()).conditions ?? blankRule(0).conditions) : blankRule(0).conditions };
      void edit(rule, { suggestions: found.suggestions, account: found.account });
    });
  }, [query.like, status]);

  // "Make a rule from this search": /mail/settings/rules?new=<query>. The query
  // goes into Conditions as typed; anything a rule can't do shows as a problem there.
  useEffect(() => {
    const text = query.new;
    if (text === undefined || status !== 'ready') return;
    navigate('/mail/settings/rules', { replace: true });
    if (blocked()) return;
    const compiled = compileRule(text, ruleContext());
    void edit({ ...blankRule(rules.length), name: text.trim(), conditions: compiled.conditions ?? blankRule(0).conditions }, { text });
  }, [query.new, status]);

  // "New rule filing mail here…" from a folder's menu: /mail/settings/rules?moveTo=<account>:<mailboxId>.
  // A new rule that moves mail into that folder, for the conditions to be filled in
  // (once that account's rules are read: the page switches to it first).
  const [moveTo, setMoveTo] = useState<{ readonly account: string; readonly folder: string } | null>(null);
  useEffect(() => {
    const target = query.moveTo;
    if (!target) return;
    navigate('/mail/settings/rules', { replace: true });
    const at = target.indexOf(':');
    const wanted = { account: at > 0 ? target.slice(0, at) : account, folder: target.slice(at + 1) };
    if (!wanted.folder || !ruleAccounts.some((item) => item.id === wanted.account)) {
      toast({ message: t('mail.rules.moveToNotHere'), tone: 'warning' });
      return;
    }
    if (wanted.account !== account) {
      setStatus('loading');
      setAccount(wanted.account);
    }
    setMoveTo(wanted);
  }, [query.moveTo]);
  useEffect(() => {
    if (moveTo?.account !== account || status !== 'ready') return;
    setMoveTo(null);
    if (blocked()) return;
    const rule = blankRule(rules.length);
    void edit({ ...rule, actions: { ...rule.actions, moveTo: { [moveTo.folder]: true } } });
  }, [moveTo, status, account]);

  const startTemplate = async (template: Template) => {
    try {
      const started = await template.start({ account, set: mailboxSets.peek().get(account), position: rules.length });
      if (!started) return;
      const saved = await edit(started.rule);
      if (!saved) started.undo?.();
    } catch {
      toast({ message: t('mail.rules.templateFailed', { name: template.label }), tone: 'error' });
    }
  };

  const toggle = async (rule: MailRule, on: boolean) => {
    try {
      await saveRule(account, { ...rule, isEnabled: on });
      toast({ message: t(on ? 'mail.rules.turnedOn' : 'mail.rules.turnedOff', { name: rule.name }), tone: 'success' });
    } catch {
      toast({ message: t('mail.rules.saveFailed', { reason: '' }), tone: 'error' });
    }
  };

  const remove = async (rule: MailRule) => {
    try {
      await deleteRules(account, [rule.id]);
      toast({
        message: t('mail.rules.deleted', { name: rule.name }),
        tone: 'success',
        undo: () => {
          void saveRule(account, inputOf(rule)).then(() => recount(rulesByAccount.peek().get(account) ?? []));
        },
      });
    } catch {
      toast({ message: t('mail.rules.deleteFailed'), tone: 'error' });
    }
  };

  const move = async (from: number, to: number) => {
    if (to < 0 || to >= rules.length || from === to) return;
    const ids = rules.map((rule) => rule.id);
    const [moved] = ids.splice(from, 1);
    if (!moved) return;
    ids.splice(to, 0, moved);
    try {
      await reorderRules(account, ids);
      toast({ message: t('mail.rules.reordered'), tone: 'success', timeoutMs: 2500 });
    } catch {
      toast({ message: t('mail.rules.saveFailed', { reason: '' }), tone: 'error' });
    }
  };

  const run = async (rule: MailRule) => {
    const folder = await ask<string | false>((done) => <RunDialog rule={rule} set={set} onDone={done} />);
    if (folder === null) return;
    try {
      const result = await runOnExisting(account, rule, { folder: folder || null, skip: skipFolders(set), trash: set?.byRole.get('trash')?.id ?? null }, t('mail.rules.runLabel', { name: rule.name }));
      announceRun(result, rule.name);
    } catch {
      toast({ message: t('mail.rules.runFailed', { name: rule.name }), tone: 'error' });
    }
  };

  /**
   * Copy the other app's filters into rules. Stalwart then runs the rules
   * instead of that script (it keeps the script but switches it off); the page
   * checks that afterwards and says which filters really run.
   */
  const bringOver = async () => {
    if (!script) return;
    const otherName = script.name || t('mail.rules.otherAppUnnamed');
    try {
      const text = await scriptText(account, script);
      const byName = new Map((set?.list ?? []).flatMap((box) => [[(box.name ?? '').toLowerCase(), box.id] as const, [mailboxPath(box, set?.byId ?? new Map()).toLowerCase(), box.id] as const]));
      const result = importSieve(text, (name) => byName.get(name.toLowerCase()) ?? byName.get(name.replaceAll('.', '/').toLowerCase()) ?? (name.toLowerCase() === 'inbox' ? (set?.byRole.get('inbox')?.id ?? null) : null));
      const ok = await ask<boolean>((done) => <ImportPreview rules={result.rules.map((rule, index) => ({ ...rule, position: rules.length + index }))} skipped={result.skipped} set={set} onDone={done} />);
      if (!ok) return;
      const made = await createRules(
        account,
        result.rules.map((rule, index) => ({ ...rule, position: rules.length + index })),
      );
      if (made.refused.length) toast({ message: t('mail.rules.importRefused', { list: made.refused.map((item) => `${item.name} (${item.reason})`).join('; ') }), tone: 'error', timeoutMs: 0 });
      await load();
      const still = await activeClientScript(account).catch(() => null);
      if (!made.made.length) return;
      if (still) toast({ message: plural('mail.rules.importedStillOff', made.made.length, { name: otherName }), tone: 'warning', timeoutMs: 0 });
      else toast({ message: plural('mail.rules.importedNowOn', made.made.length, { name: otherName }), tone: 'success' });
    } catch {
      toast({ message: t('mail.rules.importFailed'), tone: 'error' });
    }
  };

  const showScript = async () => {
    if (!script) return;
    try {
      const text = await scriptText(account, script);
      await ask<null>((done) => <ScriptDialog title={t('mail.rules.scriptTitle', { name: script.name })} note={t('mail.rules.scriptNote')} text={text} onDone={done} />);
    } catch {
      toast({ message: t('mail.rules.scriptFailed'), tone: 'error' });
    }
  };

  /** The script Stalwart writes from the rules, for people who read Sieve. */
  const showManaged = async () => {
    try {
      const managed = await managedScript(account);
      if (!managed) {
        toast({ message: t('mail.rules.noManagedScript'), tone: 'info' });
        return;
      }
      const text = await scriptText(account, managed);
      await ask<null>((done) => <ScriptDialog title={t('mail.rules.managedTitle')} note={t('mail.rules.managedNote')} text={text} onDone={done} />);
    } catch {
      toast({ message: t('mail.rules.scriptFailed'), tone: 'error' });
    }
  };

  const importFile = async (file: File) => {
    try {
      const { rules: found, missing } = rulesFromFile(await file.text(), set, rules.length);
      const made = await createRules(account, found);
      toast({ message: plural('mail.rules.imported', made.made.length), tone: made.made.length ? 'success' : 'info' });
      if (made.refused.length) toast({ message: t('mail.rules.importRefused', { list: made.refused.map((item) => `${item.name} (${item.reason})`).join('; ') }), tone: 'error', timeoutMs: 0 });
      if (missing.length) toast({ message: t('mail.rules.importMissing', { list: [...new Set(missing)].join(', ') }), tone: 'warning' });
      recount(rulesByAccount.peek().get(account) ?? []);
    } catch {
      toast({ message: t('mail.rules.importFileFailed', { name: file.name }), tone: 'error' });
    }
  };

  const newMenu: MenuEntry[] = [
    { id: 'blank', label: t('mail.rules.newBlank'), icon: 'plus', run: () => void edit(blankRule(rules.length)) },
    { kind: 'separator' },
    { kind: 'heading', label: t('mail.rules.templates') },
    ...templates().map((template): MenuEntry => ({ id: template.id, label: template.label, icon: 'sparkles', run: () => void startTemplate(template) })),
  ];

  if (!ruleAccounts.length) return <EmptyState icon="filter" title={t('mail.rules.noAccount')} />;
  const ctx = ruleContext();

  return (
    <>
      {ruleAccounts.length > 1 ? (
        <div class="mail-settings-row">
          <Select label={t('mail.settings.account')} options={ruleAccounts.map((item) => ({ value: item.id, label: item.name }))} value={account} onChange={setAccount} />
        </div>
      ) : null}
      {script ? (
        <div class="mail-banner mail-banner-warning mail-rules-other" role="status">
          <Icon name="warning" size={18} />
          <span class="mail-banner-text">{t('mail.rules.otherApp', { name: script.name || t('mail.rules.otherAppUnnamed') })}</span>
          <Button size="sm" variant="ghost" onClick={() => showScript()}>
            {t('mail.rules.showScript')}
          </Button>
          <Button size="sm" variant="primary" onClick={() => bringOver()}>
            {t('mail.rules.bringOver')}
          </Button>
        </div>
      ) : null}
      <SettingsGroup
        title={t('mail.rules.title')}
        hint={t('mail.rules.hint')}
        actions={
          <>
            <input
              ref={fileInput}
              type="file"
              accept=".json,application/json"
              class="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void importFile(file);
              }}
            />
            <MenuButton
              label={t('mail.rules.more')}
              icon="more"
              variant="ghost"
              size="sm"
              disabled={status !== 'ready'}
              entries={[
                { id: 'import', label: t('mail.rules.importFile'), icon: 'upload', disabled: readOnly, run: () => fileInput.current?.click() },
                { id: 'export', label: t('mail.rules.exportAll'), icon: 'download', disabled: !rules.length, run: () => exportRules(rules, set) },
                { kind: 'separator' },
                { id: 'sieve', label: t('mail.rules.showManaged'), icon: 'file-text', hint: t('mail.rules.showManagedHint'), run: () => showManaged() },
              ]}
            />
            <MenuButton label={t('mail.rules.new')} icon="plus" variant="primary" size="sm" disabled={status !== 'ready' || readOnly} entries={newMenu}>
              {t('mail.rules.new')}
            </MenuButton>
          </>
        }
      >
        {status === 'loading' ? <Skeleton lines={4} /> : null}
        {status === 'error' ? <ErrorState title={t('mail.rules.loadFailed')} onRetry={() => void load()} /> : null}
        {status === 'ready' && !rules.length ? <EmptyState icon="filter" title={t('mail.rules.empty')} body={t('mail.rules.emptyHint')} /> : null}
        {status === 'ready' && rules.length ? (
          <ol class="mail-rule-list" aria-label={t('mail.rules.title')}>
            {rules.map((rule, index) => {
              const count = counts.get(rule.id);
              return (
                <li
                  key={rule.id}
                  class={ruleRowClass(rule, index, rules, dragging, over)}
                  draggable={!readOnly}
                  onDragStart={(event) => {
                    setDragging(rule.id);
                    event.dataTransfer?.setData('text/plain', rule.id);
                  }}
                  onDragEnd={() => {
                    setDragging(null);
                    setOver(null);
                  }}
                  onDragOver={(event) => {
                    if (!dragging) return;
                    event.preventDefault();
                    if (over !== rule.id) setOver(rule.id);
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((now) => (now === rule.id ? null : now));
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const from = rules.findIndex((item) => item.id === dragging);
                    setDragging(null);
                    setOver(null);
                    void move(from, index);
                  }}
                >
                  <span class="mail-rule-grip" aria-hidden="true">
                    <Icon name="grip" size={16} />
                  </span>
                  <Check variant="switch" label={t('mail.rules.onOff', { name: rule.name })} class="mail-rule-switch" checked={rule.isEnabled} disabled={readOnly} onChange={(on) => void toggle(rule, on)} />
                  <button type="button" class="mail-rule-main" disabled={readOnly} onClick={() => void edit(rule)}>
                    <span class="mail-rule-name">{rule.name}</span>
                    <span class="mail-rule-when">
                      <code>{ruleText(rule.conditions, ctx) || t('mail.rules.allMail')}</code>
                    </span>
                    <span class="mail-rule-does">{describeActions(rule.actions, set).join(' · ')}</span>
                  </button>
                  <span class="mail-rule-count" title={t('mail.rules.countHint')}>
                    {countLabel(count)}
                  </span>
                  <span class="mail-rule-move">
                    <IconButton icon="chevron-up" label={t('mail.rules.moveUp', { name: rule.name })} size="xs" variant="ghost" disabled={readOnly || index === 0} onClick={() => move(index, index - 1)} />
                    <IconButton icon="chevron-down" label={t('mail.rules.moveDown', { name: rule.name })} size="xs" variant="ghost" disabled={readOnly || index === rules.length - 1} onClick={() => move(index, index + 1)} />
                  </span>
                  <MenuButton
                    label={t('mail.rules.ruleMenu', { name: rule.name })}
                    icon="more"
                    variant="ghost"
                    size="xs"
                    entries={[
                      { id: 'edit', label: t('mail.rules.edit'), icon: 'pencil', disabled: readOnly, run: () => void edit(rule) },
                      { id: 'run', label: t('mail.rules.runNowMenu'), icon: 'refresh', disabled: count === null, run: () => void run(rule) },
                      { id: 'duplicate', label: t('mail.rules.duplicate'), icon: 'copy', disabled: readOnly, run: () => void edit({ name: t('mail.rules.copyName', { name: rule.name }), isEnabled: rule.isEnabled, position: rules.length, conditions: rule.conditions, actions: rule.actions }) },
                      { id: 'export', label: t('mail.rules.export'), icon: 'download', run: () => exportRules([rule], set) },
                      { kind: 'separator' },
                      {
                        id: 'delete',
                        label: t('mail.rules.delete'),
                        icon: 'trash',
                        danger: true,
                        disabled: readOnly,
                        run: () =>
                          void confirmDialog({ title: t('mail.rules.deleteTitle', { name: rule.name }), body: t('mail.rules.deleteBody'), confirmLabel: t('mail.rules.delete'), danger: true }).then((ok) => {
                            if (ok) void remove(rule);
                          }),
                      },
                    ]}
                  />
                </li>
              );
            })}
          </ol>
        ) : null}
      </SettingsGroup>
    </>
  );
}
