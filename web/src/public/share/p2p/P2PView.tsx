// Send files straight to another browser, or receive them: the guest page's
// /p2p and the signed-in /p2p screen both show this. The files never touch the
// server; both pages must stay open until they arrive.
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { MessageKey } from '@contracts/ui';
import { Button, IconButton } from '@kit/button';
import { chooseFiles, DropHint, useFileDrop } from '@kit/drop';
import { Check, TextField } from '@kit/field';
import { Icon } from '@kit/icons';
import { Spinner } from '@kit/states';
import { TabPanel, Tabs } from '@kit/tabs';
import { fileIcon, formatSize } from '@lib/files';
import { t } from '@lib/i18n';
import { registerShareIcons } from '../icons';
import type { QrShape } from './qr';
import type { InFile, OutFile, P2PSession, Problem, Transfer } from './session';
import { roomLink } from './session';

const TABS_ID = 'p2p-mode';

export interface P2PViewProps {
  readonly session: P2PSession;
  /** Why the room in the address can't be joined, as the server saw it ('not_found' | 'requires_login'). */
  readonly roomError?: string | null;
  /** Where "Sign in" goes (guests). */
  readonly loginHref?: string | null;
}

/** "3.2 MB of 10 MB · 4.1 MB/s · about 2 s left" */
export function progressText(transfer: Transfer): string {
  const parts = [t('public-share.p2p.progress', { done: formatSize(transfer.done), size: formatSize(transfer.size) })];
  if (transfer.speed > 0) {
    parts.push(t('public-share.p2p.speed', { speed: formatSize(Math.round(transfer.speed)) }));
    const left = Math.max(transfer.size - transfer.done, 0) / transfer.speed;
    if (left >= 1) parts.push(t('public-share.p2p.left', { seconds: Math.ceil(left) }));
  }
  return parts.join(' · ');
}

function percent(done: number, size: number): number {
  return size > 0 ? Math.min(100, Math.floor((done / size) * 100)) : 100;
}

function personName(session: P2PSession): string {
  const peer = session.peer.value;
  if (!peer) return '';
  return peer.guest ? t('public-share.p2p.aGuest') : peer.username;
}

function copy(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}

export function P2PView({ session, roomError, loginHref }: Readonly<P2PViewProps>) {
  registerShareIcons();
  useEffect(() => session.start(), [session]);

  const role = session.role.value;
  const room = session.roomId.value;
  const phase = session.phase.value;
  const problem = session.problem.value;
  const signedIn = session.me.value ? !session.me.value.guest : null;

  if (problem?.code === 'unsupported' || problem?.code === 'disabled') {
    return (
      <div class="share-p2p">
        <Notice tone="error" icon="circle-alert">
          {t(problem.code === 'disabled' ? 'public-share.p2p.problem.disabled' : 'public-share.p2p.problem.unsupported')}
        </Notice>
      </div>
    );
  }

  return (
    <div class="share-p2p">
      <p class="share-p2p-lead">
        <Icon name="zap" size={16} />
        <span>{t('public-share.p2p.lead')}</span>
      </p>
      {roomError && !room ? <RoomNotice error={roomError} loginHref={loginHref ?? null} /> : null}
      {problem ? <ProblemNotice problem={problem} session={session} loginHref={loginHref ?? null} /> : null}
      {room && role === 'send' ? <SendRoom session={session} /> : null}
      {room && role === 'receive' ? <ReceiveRoom session={session} /> : null}
      {room ? null : (
        <>
          <Tabs
            idBase={TABS_ID}
            label={t('public-share.p2p.mode')}
            items={[
              { id: 'send', label: t('public-share.p2p.send'), icon: 'upload' },
              { id: 'receive', label: t('public-share.p2p.receive'), icon: 'receive' },
            ]}
            value={role}
            onChange={(next) => {
              session.role.value = next === 'receive' ? 'receive' : 'send';
              session.problem.value = null;
            }}
          />
          <TabPanel idBase={TABS_ID} id="send" active={role === 'send'} class="share-p2p-panel">
            <SendStart session={session} signedIn={signedIn} />
          </TabPanel>
          <TabPanel idBase={TABS_ID} id="receive" active={role === 'receive'} class="share-p2p-panel">
            <ReceiveStart session={session} busy={phase === 'connecting' && role === 'receive'} />
          </TabPanel>
        </>
      )}
      <LogDetails session={session} />
    </div>
  );
}

function Notice({ tone, icon, children }: Readonly<{ tone: 'info' | 'error' | 'warning'; icon: string; children: ComponentChildren }>) {
  return (
    <div class={`share-notice share-notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon name={icon} size={18} />
      <div class="share-notice-text">{children}</div>
    </div>
  );
}

function SignInLink({ href }: Readonly<{ href: string | null }>) {
  if (!href) return null;
  return (
    <a class="btn kit-btn btn-sm btn-primary share-notice-action" href={href}>
      <Icon name="log-in" size={16} />
      {t('public-share.signIn')}
    </a>
  );
}

function RoomNotice({ error, loginHref }: Readonly<{ error: string; loginHref: string | null }>) {
  if (error === 'requires_login') {
    return (
      <Notice tone="warning" icon="lock">
        <p>{t('public-share.p2p.problem.requires_login')}</p>
        <SignInLink href={loginHref} />
      </Notice>
    );
  }
  return (
    <Notice tone="error" icon="unlink">
      <p>{t('public-share.p2p.problem.room_not_found')}</p>
    </Notice>
  );
}

function ProblemNotice({ problem, session, loginHref }: Readonly<{ problem: Problem; session: P2PSession; loginHref: string | null }>) {
  const key = `public-share.p2p.problem.${problem.code}` as MessageKey;
  if (problem.code === 'link_failed') {
    return (
      <Notice tone="warning" icon="warning">
        <p>{t(key)}</p>
        <Button size="sm" variant="secondary" icon="refresh" onClick={() => session.reconnect()}>
          {t('public-share.p2p.reconnect')}
        </Button>
      </Notice>
    );
  }
  return (
    <Notice tone={problem.code === 'requires_login' ? 'warning' : 'error'} icon={problem.code === 'requires_login' ? 'lock' : 'circle-alert'}>
      <p>{problem.code === 'server' && problem.message ? t('public-share.p2p.problem.serverSaid', { message: problem.message }) : t(key)}</p>
      {problem.code === 'requires_login' && session.me.value?.guest ? <SignInLink href={loginHref} /> : null}
    </Notice>
  );
}

// ----------------------------------------------------------------------------- send

function Picker({ session, compact }: Readonly<{ session: P2PSession; compact?: boolean }>) {
  const zone = useRef<HTMLDivElement>(null);
  const over = useFileDrop(zone, (files) => session.addFiles(files.map((one) => one.file)), { folders: false });
  const choose = async () => {
    const picked = await chooseFiles({ multiple: true });
    session.addFiles(picked.map((one) => one.file));
  };
  return (
    <div ref={zone} class={compact ? 'share-drop share-drop-compact' : 'share-drop'}>
      <DropHint shown={over.value} label={t('public-share.p2p.dropHere')} />
      <Icon name="upload" size={compact ? 18 : 28} />
      <p class="share-drop-text">{t(compact ? 'public-share.p2p.addMore' : 'public-share.p2p.chooseOrDrop')}</p>
      <Button size="sm" variant={compact ? 'ghost' : 'secondary'} icon="plus" onClick={choose}>
        {t('public-share.p2p.choose')}
      </Button>
    </div>
  );
}

function OutRow({ item, session, transfer }: Readonly<{ item: OutFile; session: P2PSession; transfer: Transfer | null }>) {
  let state: ComponentChildren = null;
  if (item.state === 'queued') state = <span class="share-muted">{t('public-share.p2p.state.queued')}</span>;
  else if (item.state === 'sending') state = <span class="share-p2p-pct">{transfer?.id === item.id ? `${percent(transfer.done, transfer.size)}%` : '…'}</span>;
  else if (item.state === 'sent')
    state = (
      <span class="share-p2p-done">
        <Icon name="circle-check" size={14} />
        {t('public-share.p2p.state.sent')}
      </span>
    );
  return (
    <li class="share-p2p-file" data-state={item.state}>
      <Icon name={fileIcon(item.type, item.name)} size={18} />
      <span class="share-p2p-file-name" title={item.name}>
        {item.name}
      </span>
      <span class="share-muted share-p2p-file-size">{formatSize(item.size)}</span>
      {state}
      {item.state === 'sending' ? null : <IconButton icon="x" size="xs" label={t('public-share.p2p.remove', { name: item.name })} onClick={() => session.removeFile(item.id)} />}
    </li>
  );
}

function OutList({ session }: Readonly<{ session: P2PSession }>) {
  const files = session.outgoing.value;
  if (!files.length) return null;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  return (
    <div class="share-p2p-files">
      <p class="share-subhead">{t('public-share.p2p.filesTotal', { count: files.length, size: formatSize(total) })}</p>
      <ul>
        {files.map((item) => (
          <OutRow key={item.id} item={item} session={session} transfer={session.transfer.value} />
        ))}
      </ul>
    </div>
  );
}

function guestsHint(guests: boolean, signedIn: boolean | null): MessageKey {
  if (guests) return 'public-share.p2p.guestsOn';
  return signedIn === false ? 'public-share.p2p.guestsOffGuest' : 'public-share.p2p.guestsOff';
}

function SendStart({ session, signedIn }: Readonly<{ session: P2PSession; signedIn: boolean | null }>) {
  const [guests, setGuests] = useState(false);
  const ready = session.me.value !== null;
  const files = session.outgoing.value;
  return (
    <div class="share-p2p-stack">
      <Picker session={session} />
      <OutList session={session} />
      <Check
        variant="switch"
        label={t('public-share.p2p.guests')}
        description={t(guestsHint(guests, signedIn))}
        checked={guests}
        onChange={setGuests}
      />
      <div class="share-p2p-actions">
        <Button variant="primary" icon="link" disabled={!files.length || !ready} onClick={() => {
            session.create(guests);
          }}
        >
          {t('public-share.p2p.makeLink')}
        </Button>
        {ready ? null : <Spinner size="sm" label={t('public-share.p2p.connecting')} />}
      </div>
    </div>
  );
}

function QrCode({ text, label }: Readonly<{ text: string; label: string }>) {
  const [shape, setShape] = useState<QrShape | null>(null);
  useEffect(() => {
    let live = true;
    import('./qr').then(
      (module) => {
        if (live) setShape(module.qrShape(text));
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [text]);
  if (!shape) {
    return (
      <div class="share-qr share-qr-wait">
        <Spinner size="sm" />
      </div>
    );
  }
  return (
    <svg class="share-qr" viewBox={`0 0 ${shape.size} ${shape.size}`} role="img" aria-label={label} shape-rendering="crispEdges">
      <path d={shape.path} />
    </svg>
  );
}

function statusOf(session: P2PSession): { key: MessageKey; params?: Record<string, string>; busy: boolean } {
  const name = personName(session);
  switch (session.phase.value) {
    case 'connecting':
      return { key: 'public-share.p2p.status.reconnecting', busy: true };
    case 'waiting':
      return session.role.value === 'send' ? { key: 'public-share.p2p.status.waitingReceiver', busy: true } : { key: 'public-share.p2p.status.waitingSender', busy: true };
    case 'linking':
      return name ? { key: 'public-share.p2p.status.linkingTo', params: { name }, busy: true } : { key: 'public-share.p2p.status.linking', busy: true };
    case 'linked':
      return session.role.value === 'send'
        ? { key: 'public-share.p2p.status.linkedSend', params: { name: name || t('public-share.p2p.theOther') }, busy: false }
        : { key: 'public-share.p2p.status.linkedReceive', busy: false };
    default:
      return { key: 'public-share.p2p.status.idle', busy: false };
  }
}

function Status({ session }: Readonly<{ session: P2PSession }>) {
  const status = statusOf(session);
  return (
    <p class="share-p2p-status" role="status" data-phase={session.phase.value}>
      {status.busy ? <Spinner size="xs" /> : <Icon name="circle-check" size={16} />}
      <span>{t(status.key, status.params)}</span>
    </p>
  );
}

function Progress({ transfer }: Readonly<{ transfer: Transfer | null }>) {
  if (!transfer) return null;
  return (
    <div class="share-p2p-progress">
      <p class="share-p2p-progress-name">{transfer.name}</p>
      <progress class="progress progress-primary" value={transfer.done} max={Math.max(transfer.size, 1)} aria-label={transfer.name} />
      <p class="share-muted">{progressText(transfer)}</p>
    </div>
  );
}

function SendRoom({ session }: Readonly<{ session: P2PSession }>) {
  const room = session.roomId.value ?? '';
  const link = roomLink(room);
  return (
    <div class="share-p2p-stack">
      <div class="share-p2p-room">
        <QrCode text={link} label={t('public-share.p2p.qrLabel')} />
        <div class="share-p2p-room-text">
          <TextField
            label={t('public-share.p2p.link')}
            value={link}
            onValue={() => undefined}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            trailing={<IconButton icon="copy" size="sm" label={t('public-share.p2p.copyLink')} onClick={() => copy(link)} />}
          />
          <p class="share-muted share-p2p-who">
            <Icon name={session.guestsAllowed.value ? 'globe' : 'lock'} size={14} />
            <span>{t(session.guestsAllowed.value ? 'public-share.p2p.anyoneWithLink' : 'public-share.p2p.accountsOnly')}</span>
          </p>
          <p class="share-muted">{t('public-share.p2p.keepOpen')}</p>
        </div>
      </div>
      <Status session={session} />
      <Progress transfer={session.transfer.value} />
      <OutList session={session} />
      <Picker session={session} compact />
      <div class="share-p2p-actions">
        {session.phase.value === 'linked' || session.peer.value ? (
          <Button variant="ghost" size="sm" icon="refresh" onClick={() => session.reconnect()}>
            {t('public-share.p2p.reconnect')}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" icon="x" onClick={() => session.leave()}>
          {t('public-share.p2p.stop')}
        </Button>
      </div>
    </div>
  );
}

// -------------------------------------------------------------------------- receive

function ReceiveStart({ session, busy }: Readonly<{ session: P2PSession; busy: boolean }>) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const join = (event?: Event) => {
    event?.preventDefault();
    if (session.join(text)) setError(null);
    else setError(t('public-share.p2p.badCode'));
  };
  return (
    <form class="share-p2p-stack" onSubmit={join}>
      <TextField
        label={t('public-share.p2p.codeLabel')}
        hint={t('public-share.p2p.codeHint')}
        value={text}
        onValue={(value) => {
          setText(value);
          setError(null);
        }}
        error={error}
        autoComplete="off"
        spellcheck={false}
      />
      <div class="share-p2p-actions">
        <Button type="submit" variant="primary" icon="receive" disabled={!text.trim() || !session.me.value} busy={busy}>
          {t('public-share.p2p.connect')}
        </Button>
      </div>
    </form>
  );
}

function InRow({ item, session, transfer }: Readonly<{ item: InFile; session: P2PSession; transfer: Transfer | null }>) {
  let action: ComponentChildren;
  if (item.state === 'done' && item.url) {
    action = (
      <a class="btn kit-btn btn-sm btn-primary" href={item.url} download={item.name}>
        <Icon name="download" size={16} />
        {t('public-share.p2p.save')}
      </a>
    );
  } else if (item.state === 'receiving') {
    action = <span class="share-p2p-pct">{transfer?.id === item.id ? `${percent(transfer.done, transfer.size)}%` : '…'}</span>;
  } else if (item.state === 'requested') {
    action = <span class="share-muted">{t('public-share.p2p.state.requested')}</span>;
  } else {
    action = (
      <Button size="sm" variant="soft" icon="download" onClick={() => session.request(item.id)} disabled={session.phase.value !== 'linked'}>
        {t('public-share.p2p.get')}
      </Button>
    );
  }
  return (
    <li class="share-p2p-file" data-state={item.state}>
      <Icon name={fileIcon(item.type, item.name)} size={18} />
      <span class="share-p2p-file-name" title={item.name}>
        {item.name}
      </span>
      <span class="share-muted share-p2p-file-size">{formatSize(item.size)}</span>
      {action}
    </li>
  );
}

function ReceiveRoom({ session }: Readonly<{ session: P2PSession }>) {
  const files = session.incoming.value;
  const summary = session.summary.value;
  const offered = files.filter((file) => file.state === 'offered').length;
  return (
    <div class="share-p2p-stack">
      <Status session={session} />
      {summary && !files.length ? (
        <p class="share-p2p-summary">
          <Icon name="files" size={18} />
          <span>{t('public-share.p2p.summary', { name: summary.name, size: formatSize(summary.size) })}</span>
        </p>
      ) : null}
      <Progress transfer={session.transfer.value} />
      {files.length ? (
        <div class="share-p2p-files">
          <div class="share-p2p-files-head">
            <p class="share-subhead">{t('public-share.p2p.offered', { count: files.length })}</p>
            {offered > 1 ? (
              <Button size="sm" variant="secondary" icon="download" onClick={() => session.requestAll()} disabled={session.phase.value !== 'linked'}>
                {t('public-share.p2p.getAll')}
              </Button>
            ) : null}
          </div>
          <ul>
            {files.map((item) => (
              <InRow key={item.id} item={item} session={session} transfer={session.transfer.value} />
            ))}
          </ul>
        </div>
      ) : null}
      <p class="share-muted">{t('public-share.p2p.keepOpenReceive')}</p>
      <div class="share-p2p-actions">
        {session.phase.value === 'linked' ? (
          <Button variant="ghost" size="sm" icon="refresh" onClick={() => session.reconnect()}>
            {t('public-share.p2p.reconnect')}
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" icon="x" onClick={() => session.leave()}>
          {t('public-share.p2p.leave')}
        </Button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------ log

function LogDetails({ session }: Readonly<{ session: P2PSession }>) {
  const lines = session.log.value;
  if (!lines.length) return null;
  return (
    <details class="share-p2p-log">
      <summary>{t('public-share.p2p.details')}</summary>
      <ol>
        {lines.map((line, index) => (
          <li key={`${line.at}-${index}`} data-tone={line.tone}>
            <time dateTime={new Date(line.at).toISOString()}>{new Date(line.at).toLocaleTimeString()}</time> {t(line.key, line.params)}
          </li>
        ))}
      </ol>
    </details>
  );
}
