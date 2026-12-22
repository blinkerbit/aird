// Search (/search): find text inside your files, or files by name, in all your
// files or in one folder (/search?path=<folder>, from Files). The address
// holds the search (?q=&mode=&pattern=), so it can be bookmarked and Back
// returns to it. Hits stream in grouped by file; Stop (or Escape) keeps what
// was found.
import { useEffect, useId, useState } from 'preact/hooks';
import type { TargetedKeyboardEvent } from 'preact';
import type { RouteProps } from '@contracts/section';
import type { MessageKey } from '@contracts/ui';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { TextField } from '@kit/field';
import { EmptyState, Spinner } from '@kit/states';
import { navigate, t, useMe } from '@shell';
import type { Mode, Query } from './data/query';
import { ALL_FILES, cleanFolder, folderPattern, patternProblem, QUICK_PATTERNS, queryFrom, sameQuery, TEXT_MAX, urlFor } from './data/query';
import type { Run } from './data/run';
import { isRunning, MAX_MATCHES, run, startSearch, stopSearch } from './data/run';
import { DeviceResults } from './ui/DeviceResults';
import { Results } from './ui/Results';

const MODES: readonly Mode[] = ['content', 'filename'];

function here(): string {
  return `${globalThis.location.pathname}${globalThis.location.search}`;
}

/** What the search is doing or did, for the status line. */
function summary(current: Run): string {
  const counts = { matches: current.matches, files: current.files.length, looked: current.looked };
  switch (current.phase) {
    case 'connecting':
      return t('search.status.starting');
    case 'searching':
      return t('search.status.searching', counts);
    case 'done':
      return current.matches ? t('search.status.done', counts) : t('search.status.none', counts);
    case 'stopped':
      return t('search.status.stopped', counts);
    case 'capped':
      return t('search.status.capped', { max: MAX_MATCHES });
    case 'signedOut':
      return t('search.status.signedOut');
    default:
      return '';
  }
}

function errorText(error: string): string {
  // The server's own words for a pattern or text it refused; never a raw crash.
  if (!error) return t('search.error.lost');
  if (error.startsWith('Search failed')) return t('search.error.failed');
  return t('search.error.server', { message: error });
}

function Status({ current }: Readonly<{ current: Run }>) {
  const running = isRunning(current.phase);
  const failed = current.phase === 'error';
  return (
    <div class="search-status" role="status" data-tone={failed ? 'error' : undefined}>
      {running ? <Spinner size="xs" /> : null}
      <span>{failed ? errorText(current.error) : summary(current)}</span>
      {current.phase === 'signedOut' ? (
        <a class="search-link" href={`/login?next=${encodeURIComponent(here())}`}>
          {t('search.signIn')}
        </a>
      ) : null}
      {running && current.at ? <span class="search-at">{current.at}</span> : null}
    </div>
  );
}

function PatternField({ pattern, onPattern, folder, onLeaveFolder }: Readonly<{ pattern: string; onPattern: (value: string) => void; folder: string; onLeaveFolder: () => void }>) {
  return (
    <div class="search-scope">
      {folder ? (
        <div class="search-folder-chip">
          <Chip icon="folder" label={t('search.form.inFolder', { folder })} onRemove={onLeaveFolder} />
        </div>
      ) : null}
      <TextField label={t('search.form.pattern')} hint={t('search.form.patternHint')} value={pattern} onValue={onPattern} size="sm" class="search-pattern" inputClass="search-mono" spellcheck={false} autoComplete="off" />
      <div class="search-quick" role="group" aria-label={t('search.form.quick')}>
        {QUICK_PATTERNS.map((quick) => {
          const value = folder && quick.pattern.startsWith('**/') ? `${folder}/${quick.pattern}` : quick.pattern;
          return <Chip key={quick.id} size="sm" label={t(`search.quick.${quick.id}`)} selected={pattern === value} onClick={() => onPattern(value)} />;
        })}
      </div>
    </div>
  );
}

export default function SearchScreen({ query }: Readonly<RouteProps>) {
  const headingId = useId();
  const off = useMe()?.flags['super_search'] === false;
  const asked = queryFrom(query);
  const current = run.value;
  const [folder, setFolder] = useState(() => cleanFolder(query['path'] ?? ''));
  const [text, setText] = useState(asked?.text ?? '');
  const [mode, setMode] = useState<Mode>(asked?.mode ?? 'content');
  const [pattern, setPattern] = useState(asked?.pattern ?? folderPattern(folder));
  const [problem, setProblem] = useState<MessageKey | null>(null);

  // The address asks for a search: show it when it's the one we have, else run it.
  useEffect(() => {
    if (!asked || off) return;
    setText(asked.text);
    setMode(asked.mode);
    setPattern(asked.pattern);
    if (!run.value || !sameQuery(run.value.query, asked)) startSearch(asked);
  }, [asked?.text, asked?.mode, asked?.pattern, off]);

  if (off) {
    return (
      <section class="search-screen" aria-labelledby={headingId}>
        <header class="search-header">
          <h1 id={headingId} class="search-title">
            {t('search.title')}
          </h1>
        </header>
        <EmptyState icon="search" title={t('search.off.title')} body={t('search.off.body')} />
      </section>
    );
  }

  const submit = (event: Event) => {
    event.preventDefault();
    const wanted: Query = { text: text.trim(), mode, pattern: pattern.trim() };
    const bad: MessageKey | null = wanted.text ? patternProblem(wanted.pattern) : 'search.error.textEmpty';
    setProblem(bad);
    if (bad) return;
    startSearch(wanted);
    navigate(urlFor(wanted, folder));
  };
  const onKeyDown = (event: TargetedKeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && isRunning(current?.phase)) {
      event.preventDefault();
      stopSearch();
    }
  };
  const running = isRunning(current?.phase);
  const shown = current && asked && sameQuery(current.query, asked) ? current : null;

  return (
    <section class="search-screen" aria-labelledby={headingId}>
      <header class="search-header">
        <h1 id={headingId} class="search-title">
          {t('search.title')}
        </h1>
        <p class="search-lead">{t('search.lead')}</p>
      </header>
      <div class="search-body">
        <form class="search-form" role="search" aria-label={t('search.title')} onSubmit={submit} onKeyDown={onKeyDown} noValidate>
          <div class="search-modes" role="group" aria-label={t('search.form.mode')}>
            {MODES.map((value) => (
              <Chip key={value} label={t(`search.mode.${value}`)} icon={value === 'content' ? 'file-text' : 'search'} selected={mode === value} onClick={() => setMode(value)} />
            ))}
          </div>
          <div class="search-row">
            <TextField
              label={mode === 'content' ? t('search.form.text') : t('search.form.name')}
              placeholder={mode === 'content' ? t('search.form.textPlaceholder') : t('search.form.namePlaceholder')}
              hint={mode === 'content' ? t('search.form.textHint') : t('search.form.nameHint')}
              type="search"
              icon="search"
              value={text}
              onValue={setText}
              maxLength={TEXT_MAX}
              autoFocus
              spellcheck={false}
              autoComplete="off"
              class="search-query"
              {...(problem === 'search.error.textEmpty' ? { error: t(problem) } : {})}
            />
            {running ? (
              <Button variant="secondary" icon="x" onClick={stopSearch}>
                {t('search.stop')}
              </Button>
            ) : (
              <Button variant="primary" type="submit" icon="search">
                {t('search.go')}
              </Button>
            )}
          </div>
          <PatternField
            pattern={pattern}
            onPattern={setPattern}
            folder={folder}
            onLeaveFolder={() => {
              setFolder('');
              setPattern(ALL_FILES);
            }}
          />
          {problem && problem !== 'search.error.textEmpty' ? (
            <p class="text-sm text-fg-error" role="alert">
              {t(problem)}
            </p>
          ) : null}
        </form>
        {asked ? <DeviceResults text={asked.text} /> : null}
        {shown ? <Status current={shown} /> : null}
        {shown?.files.length ? (
          <Results key={`${shown.query.mode}:${shown.query.pattern}:${shown.query.text}`} files={shown.files} mode={shown.query.mode} text={shown.query.text} />
        ) : null}
        {shown ? null : <EmptyState icon="search" title={t('search.idle.title')} body={t('search.idle.body')} />}
      </div>
    </section>
  );
}
