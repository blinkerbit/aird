// The person card: who someone is and what you can do with them (chat, mail,
// call, open their page). Shown on hover or focus over a name, and on tap.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PersonRef } from '@contracts/wire.generated';
import { t } from '@lib/i18n';
import { Avatar, displayName, type Presence } from '../avatar';
import { Button } from '../button';
import { cx } from '../cx';
import type { MenuItem } from '../menu';
import { Popover } from '../popover';

export interface PersonCardProps {
  person: PersonRef;
  presence?: Presence;
  /** Said instead of the presence's own word ("Online now" in a reference's peek). */
  presenceText?: string;
  /** One line under the name, such as a local time or a status message. */
  status?: string;
  /** Buttons along the bottom (from the actions layer). Each shows a spinner, then a tick or a cross, while its run() promise works. */
  actions?: readonly MenuItem[];
  /** Where the buttons go: under the card's content (default), or right under the name. */
  actionsFirst?: boolean;
  /** A grey card for someone who can't be reached (a removed account). */
  muted?: boolean;
  class?: string;
  children?: ComponentChildren;
}

export function PersonCard({ person, presence, presenceText, status, actions = [], actionsFirst = false, muted = false, class: className, children }: Readonly<PersonCardProps>) {
  const name = displayName(person);
  const buttons = actions.length ? (
    <div class="kit-person-actions">
      {actions.map((action) => (
        <Button key={action.id} size="sm" variant="soft" icon={action.icon} disabled={action.disabled} onClick={() => action.run?.()}>
          {action.label}
        </Button>
      ))}
    </div>
  ) : null;
  return (
    <div class={cx('kit-person-card', muted && 'opacity-60', className)} data-muted={muted ? '' : undefined}>
      <div class="flex items-center gap-3">
        <Avatar person={person} size={48} presence={presence} label="" />
        <div class="min-w-0">
          <p class="truncate font-semibold">{name}</p>
          {person.email && person.email !== name ? <p class="truncate text-sm text-fg-muted">{person.email}</p> : null}
          {presence ? <p class={cx('text-xs', presence === 'online' ? 'text-fg-success' : 'text-fg-muted')}>{presenceText ?? t(`core.presence.${presence}`)}</p> : null}
          {status ? <p class="truncate text-xs text-fg-muted">{status}</p> : null}
        </div>
      </div>
      {actionsFirst ? buttons : null}
      {children}
      {actionsFirst ? null : buttons}
    </div>
  );
}

const HOVER_OPEN_MS = 450;
const HOVER_CLOSE_MS = 200;

/** A name that opens the person card on hover (after a pause), focus+Enter, or tap. */
export function PersonName({ person, presence, status, actions, class: className, children }: Readonly<PersonCardProps & { class?: string }>) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const later = (next: boolean, ms: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), ms);
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        class={cx('kit-person-name', className)}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') later(true, HOVER_OPEN_MS);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') later(false, HOVER_CLOSE_MS);
        }}
        onClick={() => {
          clearTimeout(timer.current);
          setOpen((was) => !was);
        }}
      >
        {children ?? displayName(person)}
      </button>
      <Popover
        anchor={anchor.current}
        open={open}
        onClose={() => setOpen(false)}
        role="dialog"
        label={displayName(person)}
        placement="bottom-start"
        class="kit-person-popover"
      >
        <div onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={() => later(false, HOVER_CLOSE_MS)}>
          <PersonCard person={person} presence={presence} status={status} actions={actions} />
        </div>
      </Popover>
    </>
  );
}
