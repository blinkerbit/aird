// Settings screens: Mail's, Profile's and Admin's look and work the same.
// import { SettingsFrame, … } from '@shell/parts/settings' (a part of its own,
// so sections without settings screens don't load it).
//
// A screen (SettingsFrame) lists its pages on the left with the open one
// beside them; on phones the list comes first, then the page with a way back.
// A page holds groups (SettingsGroup) of rows. Each row is one setting bound
// to its key and saved the moment it changes: account settings follow the
// person to every device, device ones stay in this browser (see ../settings.ts).
// A "Saved" note in the header confirms each change; a failed save puts the
// old value back and says so (setSetting).
//
//   <SettingsFrame title={t('profile.title')} base="/profile" page={params.page ?? null}
//     pages={[{ id: 'security', icon: 'shield', label: t('profile.page.security') }, …]}
//     render={(id) => <ProfilePage id={id} />} />
//
// Rows that aren't settings (a list of sessions, a card per passkey) use the
// same classes: settings-row, settings-list / settings-item(-main, -sub),
// settings-card(-head, -title, -body, -foot), settings-hint, settings-warning,
// settings-error, settings-row-actions (../settings.css).
import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useState } from 'preact/hooks';
import { Button, IconButton } from '@kit/button';
import { cx } from '@kit/cx';
import { Check, Select, TextField, type ChoiceOption } from '@kit/field';
import { Icon } from '@kit/icons';
import { useBreakpoint } from '@kit/layout';
import { t } from '@lib/i18n';
import { getSetting, setSetting, useSetting } from '../settings';
import { navigate } from '../state';

/** When the last change was saved (the screen's header shows "Saved" for a moment). */
export const savedAt = signal(0);

export async function saveSetting(key: string, value: unknown): Promise<void> {
  await setSetting(key, value);
  // setSetting puts the old value back (and says so) when the save fails.
  if (JSON.stringify(getSetting<unknown>(key)) === JSON.stringify(value)) savedAt.value = Date.now();
}

/** Call after saving something that isn't a setting (a form posted to its own API). */
export function markSaved(): void {
  savedAt.value = Date.now();
}

export function SavedNote() {
  const at = savedAt.value;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!at) return undefined;
    setShown(true);
    const timer = setTimeout(() => setShown(false), 2500);
    return () => clearTimeout(timer);
  }, [at]);
  return (
    <span class={`settings-saved${shown ? ' is-shown' : ''}`} role="status" aria-live="polite">
      {shown ? (
        <>
          <Icon name="check" size={14} />
          {t('core.settings.saved')}
        </>
      ) : null}
    </span>
  );
}

export interface SettingsPageLink {
  readonly id: string;
  readonly icon: string;
  readonly label: string;
}

export interface SettingsFrameProps {
  /** The screen's name ("Mail settings"): the header when no page is open, and the tab title. */
  readonly title: string;
  /** The list's URL; page `id` lives at `${base}/${id}`. */
  readonly base: string;
  readonly pages: readonly SettingsPageLink[];
  /** The page named in the URL, or null: phones then show the list, wider screens the first page. */
  readonly page: string | null;
  readonly render: (id: string) => ComponentChildren;
  /** Where the screen's back button leads ("Back to mail"); none for a section of its own. */
  readonly exit?: { readonly url: string; readonly label: string; readonly icon?: string };
  /** Extra classes on the screen (a section's own styling hook). */
  readonly class?: string;
  /** Rendered before the header: a section's loaders and dialog hosts. */
  readonly extra?: ComponentChildren;
}

export function SettingsFrame({ title, base, pages, page, render, exit, class: extraClass, extra }: Readonly<SettingsFrameProps>) {
  const phone = useBreakpoint() === 'phone';
  const chosen = pages.find((link) => link.id === page) ?? null;
  const current = chosen ?? (phone ? null : (pages[0] ?? null));

  useEffect(() => {
    document.title = current ? [current.label, title].join(' · ') : title;
  }, [current?.id, current?.label, title]);

  let back = null;
  if (phone && chosen) back = <IconButton icon="arrow-left" label={t('core.settings.allPages')} variant="ghost" onClick={() => navigate(base)} />;
  else if (exit) back = <IconButton icon="arrow-left" label={exit.label} variant="ghost" onClick={() => navigate(exit.url)} />;

  return (
    <div class={cx('settings-screen', extraClass)}>
      {extra}
      <header class="settings-head">
        {back}
        <h1 class="settings-title">{current ? current.label : title}</h1>
        <SavedNote />
        {exit && !phone ? (
          <Button size="sm" variant="ghost" icon={exit.icon} class="settings-back" onClick={() => navigate(exit.url)}>
            {exit.label}
          </Button>
        ) : null}
      </header>
      <div class={`settings-body${phone ? ' is-phone' : ''}`}>
        {phone && chosen ? null : (
          <nav class="settings-nav" aria-label={t('core.settings.pages')}>
            {pages.map((link) => (
              <PageLink key={link.id} link={link} href={`${base}/${link.id}`} current={link.id === current?.id} />
            ))}
          </nav>
        )}
        {current ? (
          <section class="settings-page" aria-label={current.label}>
            {render(current.id)}
          </section>
        ) : null}
      </div>
    </div>
  );
}

function PageLink({ link, href, current }: Readonly<{ link: SettingsPageLink; href: string; current: boolean }>) {
  return (
    <a
      href={href}
      class={`settings-nav-link${current ? ' is-current' : ''}`}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        event.preventDefault();
        navigate(href);
      }}
    >
      <Icon name={link.icon} size={18} />
      <span>{link.label}</span>
      <Icon name="chevron-right" size={16} class="settings-nav-chevron" />
    </a>
  );
}

export function SettingsGroup({ title, hint, children, actions }: Readonly<{ title: string; hint?: string; children: ComponentChildren; actions?: ComponentChildren }>) {
  const id = useId();
  return (
    <section class="settings-group" aria-labelledby={id}>
      <div class="settings-group-head">
        <div>
          <h2 id={id} class="settings-group-title">
            {title}
          </h2>
          {hint ? <p class="settings-hint">{hint}</p> : null}
        </div>
        {actions ? <div class="settings-group-actions">{actions}</div> : null}
      </div>
      <div class="settings-rows">{children}</div>
    </section>
  );
}

export function SwitchSetting({ setting, label, hint, disabled }: Readonly<{ setting: string; label: string; hint?: string; disabled?: boolean }>) {
  const [value] = useSetting<boolean>(setting);
  return (
    <div class="settings-row">
      <Check variant="switch" label={label} description={hint} checked={!!value} disabled={disabled} onChange={(on) => void saveSetting(setting, on)} />
    </div>
  );
}

export function ChoiceSetting<V extends string>({ setting, label, hint, options }: Readonly<{ setting: string; label: string; hint?: string; options: readonly ChoiceOption<V>[] }>) {
  const [value] = useSetting<V>(setting);
  return (
    <div class="settings-row">
      <Select label={label} hint={hint} options={options} value={value} onChange={(next) => void saveSetting(setting, next)} />
    </div>
  );
}

/** A number choice shown as a menu (sizes, seconds): the values are strings to the menu. */
export function NumberChoiceSetting({ setting, label, hint, options }: Readonly<{ setting: string; label: string; hint?: string; options: readonly { value: number; label: string }[] }>) {
  const [value] = useSetting<number>(setting);
  const choices: ChoiceOption<string>[] = options.map((option) => ({ value: String(option.value), label: option.label }));
  return (
    <div class="settings-row">
      <Select label={label} hint={hint} options={choices} value={String(value)} onChange={(next) => void saveSetting(setting, Number(next))} />
    </div>
  );
}

export function NumberSetting({ setting, label, hint, min, max, unit }: Readonly<{ setting: string; label: string; hint?: string; min: number; max: number; unit?: string }>) {
  const [value] = useSetting<number>(setting);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const number = Number.parseInt(draft, 10);
    setDraft(null);
    if (!Number.isFinite(number)) return;
    const clamped = Math.min(max, Math.max(min, number));
    if (clamped !== value) void saveSetting(setting, clamped);
  };
  return (
    <div class="settings-row settings-number">
      <TextField
        type="number"
        inputMode="numeric"
        label={label}
        hint={hint}
        value={draft ?? String(value)}
        min={min}
        max={max}
        onValue={setDraft}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
        trailing={unit ? <span class="settings-unit">{unit}</span> : undefined}
        size="sm"
      />
    </div>
  );
}

/** Turns a list of ids into "on" checkboxes (hover actions, muted folders). */
export function toggleIn<T>(list: readonly T[], item: T, on: boolean): T[] {
  const rest = list.filter((entry) => entry !== item);
  return on ? [...rest, item] : rest;
}
