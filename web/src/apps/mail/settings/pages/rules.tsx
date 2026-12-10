// Mail rules: the list in the order they run, with an on/off switch, how much
// mail each matches now, and Edit, Duplicate, Run now, Export and Delete (with
// undo). New rules start blank, from a template, or from a message ("Filter
// mail like this"). When another app's Sieve script is active, the list is
// read only until its filters are brought over (data/sieve).
import { useEffect, useRef, useState } from 'preact/hooks';
import { getEngine } from '@engine';
import { Button, IconButton } from '@kit/button';
import { confirmDialog, Dialog } from '@kit/dialog';
import { Check, Select } from '@kit/field';
import { Icon } from '@kit/icons';
import { MenuButton, type MenuEntry } from '@kit/menu';
import { EmptyState, ErrorState, Skeleton } from '@kit/states';
import { toast } from '@kit/toast';
import { getSetting, navigate, t } from '@shell';
import type { MailAccount } from '../../data/accounts';
import { mailboxName, mailboxPath, type MailboxSet } from '../../data/mailboxes';
import { activeClientScript, countMatches, deleteRules, readRules, reorderRules, rulesByAccount, runOnExisting, saveRule, scriptText, type ClientScript } from '../../data/rules';
import { importSieve } from '../../data/sieve';
import { compileRule, EMPTY_ACTIONS, EMPTY_CONDITIONS, ruleText, type MailRule, type RuleActions } from '../../query/rules';
import { ask } from '../../pickers/host';
import { mailboxSets } from '../../state/context';
import { plural } from '../../i18n';
import type { MailTagDef } from '../defs';
import { keywordFor } from '../../pickers/TagPicker';
import { blankRule, folderChoices, RuleEditor, ruleContext, type EditorResult, type RuleInput, type Suggestion } from '../RuleEditor';
import { SettingsGroup } from '../rows';

/** "Mark as read", "Star" or "Tag Bills". */
function keywordAction(keyword: string, tags: readonly MailTagDef[]): string {
  if (keyword === '$seen') return t('mail.rules.does.read');
  if (keyword === '$flagged') return t('mail.rules.does.star');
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
  for (const id of Object.keys(actions.moveTo)) out.push(id === trash ? t('mail.rules.does.trash') : t('mail.rules.does.move', { folder: folder(id) }));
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

interface Template {
  readonly id: string;
  readonly label: string;
  readonly build: (set: MailboxSet | undefined, position: number) => RuleInput;
}

const folderNamed = (set: MailboxSet | undefined, name: string) => set?.list.find((box) => (box.name ?? '').toLowerCase() === name.toLowerCase())?.id;

function templates(): Template[] {
  const parse = (text: string) => compileRule(text, ruleContext()).conditions ?? blankRule(0).conditions;
  return [
    {
      id: 'newsletters',
      label: t('mail.rules.template.newsletters'),
      build: (set, position) => {
        const later = folderNamed(set, t('mail.rules.template.readLater'));
        return { ...blankRule(position), name: t('mail.rules.template.newsletters'), conditions: parse('list:*'), actions: { ...blankRule(0).actions, moveTo: later ? { [later]: true } : {} } };
      },
    },
    {
      id: 'bills',
      label: t('mail.rules.template.bills'),
      build: (_set, position) => ({
        ...blankRule(position),
        name: t('mail.rules.template.bills'),
        conditions: parse('(subject:invoice OR subject:bill OR subject:"payment due" OR subject:receipt)'),
        actions: { ...blankRule(0).actions, addKeywords: { [keywordFor(t('mail.rules.template.billsTag'))]: true, $flagged: true } },
      }),
    },
    {
      id: 'accountant',
      label: t('mail.rules.template.accountant'),
      build: (_set, position) => ({ ...blankRule(position), name: t('mail.rules.template.accountant'), conditions: parse('subject:invoice has:attachment'), actions: { ...blankRule(0).actions, redirect: { addresses: {}, keepCopy: true } } }),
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

function exportRules(rules: readonly MailRule[], set: MailboxSet | undefined): void {
  const pathOf = (id: string) => {
    const box = set?.byId.get(id);
    return box && set ? mailboxPath(box, set.byId) : '';
  };
  const file: ExportFile = {
    kind: 'aird.mail.rules',
    version: 1,
    rules: rules.map((rule) => {
      const ids = [...Object.keys(rule.actions.moveTo), ...Object.keys(rule.actions.copyTo)];
      return { name: rule.name, isEnabled: rule.isEnabled, conditions: rule.conditions, actions: rule.actions, folders: Object.fromEntries(ids.map((id) => [id, pathOf(id)])) };
    }),
  };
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
function rulesFromFile(text: string, set: MailboxSet | undefined, start: number): { rules: RuleInput[]; missing: string[] } {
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

function ScriptDialog({ name, text, onDone }: Readonly<{ name: string; text: string; onDone: (value: null) => void }>) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      size="lg"
      title={t('mail.rules.scriptTitle', { name })}
      onClose={() => {
        setOpen(false);
        onDone(null);
      }}
    >
      <pre class="mail-source-text">{text}</pre>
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

  const edit = async (rule: RuleInput, suggestions: readonly Suggestion[] = [], forAccount = account) => {
    const result = await ask<EditorResult>((done) => <RuleEditor account={forAccount} set={mailboxSets.peek().get(forAccount)} rule={rule} suggestions={suggestions} onDone={done} />);
    if (!result) return;
    toast({ message: t(rule.id ? 'mail.rules.saved' : 'mail.rules.created', { name: result.name }), tone: 'success' });
    if (result.run) announceRun(result.run, result.name);
    recount(rulesByAccount.peek().get(forAccount) ?? []);
  };

  // "Filter mail like this" from a message: /mail/settings/rules?like=<account>:<id>
  useEffect(() => {
    const like = query.like;
    if (!like || status !== 'ready') return;
    navigate('/mail/settings/rules', { replace: true });
    void quickSuggestions(like).then((found) => {
      if (!found) return;
      const first = found.suggestions[0];
      const rule = { ...blankRule(rules.length), name: first?.name ?? '', conditions: first ? (compileRule(first.query, ruleContext()).conditions ?? blankRule(0).conditions) : blankRule(0).conditions };
      void edit(rule, found.suggestions, found.account);
    });
  }, [query.like, status]);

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

  const bringOver = async () => {
    if (!script) return;
    try {
      const text = await scriptText(account, script);
      const byName = new Map((set?.list ?? []).flatMap((box) => [[(box.name ?? '').toLowerCase(), box.id] as const, [mailboxPath(box, set?.byId ?? new Map()).toLowerCase(), box.id] as const]));
      const result = importSieve(text, (name) => byName.get(name.toLowerCase()) ?? byName.get(name.replaceAll('.', '/').toLowerCase()) ?? (name.toLowerCase() === 'inbox' ? (set?.byRole.get('inbox')?.id ?? null) : null));
      const ok = await ask<boolean>((done) => <ImportPreview rules={result.rules.map((rule, index) => ({ ...rule, position: rules.length + index }))} skipped={result.skipped} set={set} onDone={done} />);
      if (!ok) return;
      let made = 0;
      for (const [index, rule] of result.rules.entries()) {
        await saveRule(account, { ...rule, position: rules.length + index });
        made += 1;
      }
      toast({ message: plural('mail.rules.imported', made), tone: 'success' });
      await load();
    } catch {
      toast({ message: t('mail.rules.importFailed'), tone: 'error' });
    }
  };

  const showScript = async () => {
    if (!script) return;
    try {
      const text = await scriptText(account, script);
      await ask<null>((done) => <ScriptDialog name={script.name} text={text} onDone={done} />);
    } catch {
      toast({ message: t('mail.rules.scriptFailed'), tone: 'error' });
    }
  };

  const importFile = async (file: File) => {
    try {
      const { rules: found, missing } = rulesFromFile(await file.text(), set, rules.length);
      for (const rule of found) await saveRule(account, rule);
      toast({ message: plural('mail.rules.imported', found.length), tone: 'success' });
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
    ...templates().map((template): MenuEntry => ({ id: template.id, label: template.label, icon: 'sparkles', run: () => void edit(template.build(set, rules.length)) })),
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
        <div class="mail-banner mail-banner-warning" role="status">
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
