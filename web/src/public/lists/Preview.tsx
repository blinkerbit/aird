// A read-only look at a list (or one line and what is under it) for anyone
// who may open it, with a way into the list itself. Signed-out visitors are
// asked to sign in and come back; others hear they have no access.
import { useEffect, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { createHttp, isEngineError, readXsrfCookie } from '@engine/guest';
import type { Http } from '@engine/guest';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { t } from '@lib/i18n';

export interface PreviewLine {
  readonly text: string;
  readonly kind: string;
  readonly done: boolean;
  readonly depth: number;
}

export interface PreviewData {
  readonly title: string;
  readonly openPath: string;
  readonly items: readonly PreviewLine[];
  readonly more: number;
}

type Trouble = 'signin' | 'denied' | 'failed';
type State = { readonly status: 'loading' } | { readonly status: 'ready'; readonly preview: PreviewData } | { readonly status: Trouble };

let client: Http | null = null;

/** Tests hand in their own client. */
export function setHttp(next: Http | null): void {
  client = next;
}

function http(): Http {
  client ??= createHttp({ xsrf: readXsrfCookie });
  return client;
}

function trouble(error: unknown): Trouble {
  if (!isEngineError(error)) return 'failed';
  if (error.code === 'auth_expired' || error.status === 401) return 'signin';
  if (error.status === 403 || error.status === 404) return 'denied';
  return 'failed';
}

/** Only paths on this site (the server sends /lists?id=…). */
function local(path: string, fallback: string): string {
  return path.startsWith('/') && !path.startsWith('//') ? path : fallback;
}

function Line({ line }: Readonly<{ line: PreviewLine }>) {
  return (
    <li class="lists-pv-line" data-done={line.done ? '' : undefined} style={{ '--depth': String(Math.max(0, Math.min(5, line.depth))) }}>
      {line.kind === 'checkbox' ? (
        <span class="lists-pv-box" role="img" aria-label={line.done ? t('public-lists.done') : t('public-lists.notDone')}>
          {line.done ? <Icon name="check" size={12} /> : null}
        </span>
      ) : (
        <span class={line.kind === 'bullet' ? 'lists-bullet' : 'lists-para'} aria-hidden="true" />
      )}
      <span class="lists-pv-text">{line.text || ' '}</span>
    </li>
  );
}

function Card({ title, children }: Readonly<{ title: string; children: ComponentChildren }>) {
  return (
    <main class="lists-pv">
      <article class="lists-pv-card" aria-labelledby="lists-pv-title">
        <p class="lists-pv-eyebrow">
          <Icon name="list-checks" size={14} />
          {t('public-lists.eyebrow')}
        </p>
        <h1 id="lists-pv-title" class="lists-pv-title">
          {title}
        </h1>
        {children}
      </article>
    </main>
  );
}

function Problem({ trouble: kind, here, onRetry }: Readonly<{ trouble: Trouble; here: string; onRetry: () => void }>) {
  if (kind === 'signin') {
    return (
      <Card title={t('public-lists.signin.title')}>
        <p class="lists-pv-body">{t('public-lists.signin.body')}</p>
        <a class="btn btn-primary" href={`/login?next=${encodeURIComponent(here)}`}>
          {t('public-lists.signin.action')}
        </a>
      </Card>
    );
  }
  if (kind === 'denied') {
    return (
      <Card title={t('public-lists.denied.title')}>
        <p class="lists-pv-body">{t('public-lists.denied.body')}</p>
      </Card>
    );
  }
  return (
    <Card title={t('public-lists.failed.title')}>
      <p class="lists-pv-body">{t('public-lists.failed.body')}</p>
      <button type="button" class="btn btn-secondary" onClick={onRetry}>
        {t('public-lists.retry')}
      </button>
    </Card>
  );
}

export function Preview({ list, item }: Readonly<{ list: string; item: string }>) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [round, setRound] = useState(0);
  const here = `${globalThis.location.pathname}${globalThis.location.search}`;
  const listPath = `/lists?${new URLSearchParams(item ? { id: list, note: item } : { id: list }).toString()}`;

  useEffect(() => {
    if (!list) {
      setState({ status: 'denied' });
      return;
    }
    const stop = new AbortController();
    setState({ status: 'loading' });
    http()
      .get<PreviewData>(`/api/next/lists/${encodeURIComponent(list)}/preview`, { query: item ? { item } : {}, signal: stop.signal })
      .then(
        (preview) => setState({ status: 'ready', preview }),
        (error: unknown) => {
          if (!stop.signal.aborted) setState({ status: trouble(error) });
        },
      );
    return () => stop.abort();
  }, [list, item, round]);

  useEffect(() => {
    document.title = state.status === 'ready' ? t('public-lists.docTitle', { title: state.preview.title || t('public-lists.untitled') }) : t('public-lists.docTitleBare');
  }, [state]);

  if (state.status === 'loading') {
    return (
      <main class="lists-pv">
        <Spinner label={t('public-lists.loading')} />
      </main>
    );
  }
  if (state.status !== 'ready') return <Problem trouble={state.status} here={here} onRetry={() => setRound(round + 1)} />;
  const { preview } = state;
  return (
    <Card title={preview.title || t('public-lists.untitled')}>
      {preview.items.length ? (
        <ul class="lists-pv-lines" aria-label={t('public-lists.lines')}>
          {preview.items.map((line, index) => (
            <Line key={index} line={line} />
          ))}
        </ul>
      ) : (
        <p class="lists-pv-body">{t('public-lists.empty')}</p>
      )}
      {preview.more > 0 ? <p class="lists-pv-more">{t('public-lists.more', { count: preview.more })}</p> : null}
      <a class="btn btn-primary" href={local(preview.openPath, listPath)}>
        {t('public-lists.open')}
      </a>
    </Card>
  );
}
