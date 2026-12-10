// Small pieces the GitLab tabs share: links out to GitLab, in-page links,
// issue rows, times, titled blocks, and the "link this folder" / "add a token"
// prompts.
import type { ComponentChildren, TargetedMouseEvent } from 'preact';
import { useId } from 'preact/hooks';
import type { TagColor } from '@contracts/wire.generated';
import { Button } from '@kit/button';
import { Chip } from '@kit/chip';
import { Icon } from '@kit/icons';
import { EmptyState } from '@kit/states';
import { formatLocale } from '@lib/time';
import { t } from '@shell';
import type { IssueHit } from '../data/api';
import { fullTime, relativeTime, safeUrl } from '../data/format';

/** A link that opens GitLab in a new tab; plain text when the address isn't http(s). */
export function OutLink({ href, children, class: className, label }: Readonly<{ href: string; children: ComponentChildren; class?: string; label?: string }>) {
  const safe = safeUrl(href);
  if (!safe) return <span class={className}>{children}</span>;
  return (
    <a class={className ?? 'link'} href={safe} target="_blank" rel="noopener noreferrer" aria-label={label}>
      {children}
    </a>
  );
}

/** A plain left click (not one that asks for a new tab or window). */
export function plainClick(event: TargetedMouseEvent<HTMLElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export interface PlaceLinkProps {
  readonly href: string;
  readonly onGo: () => void;
  readonly children: ComponentChildren;
  readonly class?: string;
  readonly current?: boolean;
  readonly label?: string;
}

/**
 * A link to another place on this page: a plain click moves there in place
 * (onGo), a middle or Ctrl click still opens a new tab at `href`.
 */
export function PlaceLink({ href, onGo, children, class: className, current, label }: PlaceLinkProps) {
  return (
    <a
      href={href}
      class={className}
      aria-current={current ? 'page' : undefined}
      aria-label={label}
      onClick={(event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        onGo();
      }}
    >
      {children}
    </a>
  );
}

/** "5 minutes ago", with the full date and time on hover. */
export function When({ iso, now }: Readonly<{ iso: string | null | undefined; now: number }>) {
  const locale = formatLocale();
  const text = relativeTime(iso, now, locale);
  if (!text) return null;
  return (
    <time dateTime={iso ?? undefined} title={fullTime(iso, locale)}>
      {text}
    </time>
  );
}

export function IssueState({ state }: Readonly<{ state: string }>) {
  const closed = state.toLowerCase() === 'closed';
  return <Chip size="sm" color={closed ? 'neutral' : 'green'} label={closed ? t('gitlab.issue.closed') : t('gitlab.issue.open')} />;
}

/** "#12 Fix the login" linking to GitLab, and (optionally) which paths it mentions. */
export function IssueRow({ issue, showPaths = false }: Readonly<{ issue: IssueHit; showPaths?: boolean }>) {
  return (
    <li class="gitlab-issue">
      <Icon name="circle-dot" size={16} class="gitlab-issue-icon" />
      <span class="gitlab-issue-main">
        <OutLink href={issue.webUrl} class="gitlab-issue-link">
          <span class="gitlab-ref">#{issue.iid}</span> {issue.title || t('gitlab.issue.untitled')}
        </OutLink>
        {showPaths && issue.paths.length ? <span class="gitlab-issue-paths">{t('gitlab.issue.mentions', { paths: issue.paths.join(', ') })}</span> : null}
      </span>
      {issue.state && issue.state !== 'opened' ? <IssueState state={issue.state} /> : null}
    </li>
  );
}

export interface BlockProps {
  readonly title: string;
  readonly actions?: ComponentChildren;
  readonly children: ComponentChildren;
  readonly class?: string;
}

/** A titled block inside a tab, with optional controls on the right. */
export function Block({ title, actions, children, class: className }: BlockProps) {
  const id = useId();
  return (
    <section class={className ? `gitlab-block ${className}` : 'gitlab-block'} aria-labelledby={id}>
      <header class="gitlab-block-header">
        <h2 id={id} class="gitlab-block-title">
          {title}
        </h2>
        {actions ? <div class="gitlab-block-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  );
}

export interface SetupProps {
  /** What this part would show, such as "merge requests". */
  readonly what: string;
  readonly linked: boolean;
  readonly canWrite: boolean;
  readonly onLink: () => unknown;
  readonly onToken: () => unknown;
}

/** In place of a tab's content while the folder isn't linked or there is no token. */
export function NeedsSetup({ what, linked, canWrite, onLink, onToken }: SetupProps) {
  if (!linked) {
    return (
      <EmptyState
        icon="unlink"
        title={t('gitlab.setup.linkTitle')}
        body={t('gitlab.setup.linkBody', { what })}
        action={
          canWrite ? (
            <Button variant="primary" icon="link" onClick={onLink}>
              {t('gitlab.link.open')}
            </Button>
          ) : null
        }
      />
    );
  }
  return (
    <EmptyState
      icon="key-round"
      title={t('gitlab.setup.tokenTitle')}
      body={t('gitlab.setup.tokenBody', { what })}
      action={
        <Button variant="primary" icon="key-round" onClick={onToken}>
          {t('gitlab.token.add')}
        </Button>
      }
    />
  );
}

/** A loading line for work GitLab is slow at. */
export function SlowLoading({ title, body }: Readonly<{ title: string; body?: string }>) {
  return (
    <div class="gitlab-slow" role="status" aria-live="polite">
      <span class="loading loading-spinner loading-md" aria-hidden="true" />
      <p class="font-medium">{title}</p>
      {body ? <p class="text-sm text-fg-muted">{body}</p> : null}
    </div>
  );
}

export interface CountProps {
  readonly count: number;
  /** Already translated, with the count: "3 comments". */
  readonly label: string;
  readonly icon: string;
  readonly color?: TagColor;
}

/** A count with its icon (the words for screen readers and on hover), or nothing at none. */
export function Count({ count, label, icon, color = 'neutral' }: CountProps) {
  if (count <= 0) return null;
  return (
    <span class={`gitlab-count kit-tone-${color}`} title={label}>
      <Icon name={icon} size={14} />
      <span aria-hidden="true">{count}</span>
      <span class="sr-only">{label}</span>
    </span>
  );
}
