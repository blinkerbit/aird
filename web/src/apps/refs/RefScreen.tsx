// The /r/<word>/<name> page: what a reference link in a mail (or anywhere
// outside Aird) opens. Signed in and allowed: the item's own view, or its peek
// as a page, with "Go to ‹section›". Not allowed: "Only Ravi can open this"
// with "Ask for access". Deleted: "Deleted list". Loading the page changes
// nothing; only the button asks.
import { useEffect, useMemo } from 'preact/hooks';
import type { RefToken } from '@contracts/refs';
import type { RouteProps } from '@contracts/section';
import { Icon } from '@kit/icons';
import { goneText, kindName, LinkedFrom, openRefViewer, RefStateBody, sectionName, useOpenedRef } from '@kit/ref';
import { EmptyState } from '@kit/states';
import { t } from '@shell';
import { findTokens, kindOfWord, tokenText } from '@lib/refs/parse';
import { KIND_ICONS, refDefNow, refOffNow } from '@lib/refs/registry';
import { ensureResolved } from '@lib/refs/resolve';

/** The token a /r/ address names, or null when it names none. */
export function tokenFromRoute(word: string | undefined, name: string | undefined): RefToken | null {
  const kind = kindOfWord(word ?? '');
  if (!kind || !name) return null;
  const text = tokenText({ kind, name });
  const [found] = findTokens(text, 1);
  if (!found || found.start !== 0 || found.end !== text.length) return null;
  if (found.kind !== kind && !(kind === 'contact' && found.kind === 'person')) return null;
  return { kind, name: found.name };
}

function RefPage({ token }: { readonly token: RefToken }) {
  // A sealed title (end-to-end) opens on this device.
  const entry = useOpenedRef(token);
  const def = refDefNow(token, entry.value);
  const off = refOffNow(token, entry.value);
  const key = `${token.kind}:${token.name}`;
  const openedAt = useMemo(() => Date.now(), [key]);
  // Always a fresh answer: whoever opens the link is checked now.
  useEffect(() => {
    ensureResolved([token], true);
  }, [key]);
  const fresh = entry.at >= openedAt;
  const item = entry.value;
  const openable = fresh && item?.state === 'ok' && item.canOpen;
  let title = t('refs.title');
  if (item?.state === 'gone') title = goneText(token.kind, item.title);
  else if (item?.title) title = item.title;
  useEffect(() => {
    document.title = `${title} · ${t('core.app.name')}`;
  }, [title]);
  const section = sectionName(token.kind);
  return (
    <section class="refs-screen">
      <header class="refs-head">
        <span class="refs-head-icon" aria-hidden="true">
          <Icon name={item?.state === 'hidden' ? 'lock' : (def?.icon ?? KIND_ICONS[token.kind])} size={22} />
        </span>
        <div class="min-w-0 flex-1">
          <p class="refs-kind">{kindName(token.kind, def)}</p>
          <h1 class="refs-title">{title}</h1>
        </div>
        {openable && def && item ? (
          <a class="btn btn-primary btn-sm" href={def.href(item)}>
            {section ? t('refs.page.goTo', { section }) : t('refs.page.open')}
            <Icon name="arrow-right" size={14} />
          </a>
        ) : null}
      </header>
      <div class="refs-body">
        <RefStateBody
          token={token}
          entry={entry}
          def={def}
          off={off}
          fresh={fresh}
          mode="page"
          onOpenLarge={() => {
            if (item && openable) openRefViewer(item, null);
          }}
          onClose={() => globalThis.history.back()}
        />
      </div>
      {openable ? <LinkedFrom token={token} class="refs-linked" /> : null}
    </section>
  );
}

export default function RefScreen({ params }: Readonly<RouteProps>) {
  const token = tokenFromRoute(params.word, params.name);
  if (!token) {
    return (
      <section class="refs-screen">
        <EmptyState icon="link" title={t('refs.page.unknown')} action={<a class="btn btn-sm" href="/">{t('refs.page.home')}</a>} />
      </section>
    );
  }
  return <RefPage key={`${token.kind}:${token.name}`} token={token} />;
}
