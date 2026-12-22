"""The live bridge: Stalwart event streams to Aird's live topics, notifications and push.

Runs on worker 0 as the ``mail.live_bridge`` job (flag ``mail_live``,
``uses_stalwart``). Each run reconciles: every person the *wanted source*
names (default: nobody, until the foundation wires in who may use Mail with
:func:`set_wanted_source`) gets one EventSource stream to Stalwart, signed in
with their service password; streams of everyone else are closed.

What arrives (checked on Stalwart 1.2.2)::

    event: state          data: {"@type":"StateChange","changed":{"<acc>":{"Email":"…","EmailDelivery":"…"}}}
    event: calendarAlert  data: {"@type":"CalendarAlert","accountId":…,"calendarEventId":…,"alertId":…}
    event: ping           data: {"interval": 60}

and what happens:

* the types whose state moved go to ``aird.next.live.publish_state`` on topic
  ``mail:<accountId>``; the last state per account is kept in
  ``mail_live_state`` so a reconnect can tell clients what they missed;
* ``EmailDelivery`` means new mail: new, unread, non-draft messages in an Inbox
  (unless the person's preferences say otherwise, and never in muted accounts
  or mailboxes) go to ``aird.next.live.notify``: an in-tab ``notify`` plus a
  web push with the same id and Archive / Mark read buttons
  (:mod:`aird.next.mail.push_actions`);
* new mail also gets its automatic tags (``newsletter``, ``invite``,
  ``mentions-me``; :mod:`aird.next.mail.autotags`), whatever the notification
  settings, and a mail whose ``X-Aird-Mentions`` header names the person is
  announced as "Ravi mentioned you: ‹subject›" and kept in Notifications
  (kind ``mention``);
* ``CalendarAlert`` becomes a ``calendar.alert`` reminder the same way.

Preferences come from :func:`set_prefs_source` (the foundation maps the
settings ``mail.notifications`` and ``notify.quiet_hours`` onto the keys read
here). Quiet hours, or push turned off, stop the push, not the in-tab notice. A 401 flags the
credential (:func:`aird.next.mail.creds.reject`) and that stream stops for
good; other failures reconnect after a random, growing delay.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import random
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import quote

from aird.next import flags
from aird.next import live as next_live
from aird.next.core import staging
from aird.next.jobs import Job
from aird.next.mail import accounts, autotags, creds, push_actions, rawhttp, upstream
from aird.next.mail import db as mail_db
from aird.next.mail.e2ee import push as e2ee_push

logger = logging.getLogger(__name__)

JOB_NAME = "mail.live_bridge"
PLUGIN = "mail"
MAIL = "urn:ietf:params:jmap:mail"
CALENDARS = "urn:ietf:params:jmap:calendars"

RECONCILE_S = 30.0
PING_S = 60
IDLE_S = PING_S * 2 + 30
WATCH_EVERY_S = 5.0
EVENTSOURCE_PATH = f"/jmap/eventsource/?types=*&closeafter=no&ping={PING_S}"
MAX_STREAMS = 2000
BACKOFF_BASE_S = 5.0
BACKOFF_MAX_S = 900.0
STABLE_S = 120.0
START_SPREAD_S = 10.0
#: After a stream ends for a reason the person must fix (no mailbox, password
#: missing or refused), look again no sooner than this.
RECHECK_S = 300.0
MAX_EVENT_BYTES = 1 << 20
NOTIFY_WINDOW_S = 900
#: A calendar reminder pushed later than this is no use; the push service drops it.
ALERT_PUSH_TTL_S = 3600
MAX_PUSH_PER_BATCH = 3
REMEMBER_IDS = 500
RESYNC_ACCOUNTS = 10
EMAIL_PROPERTIES = ["id", "threadId", "mailboxIds", "keywords", "from", "subject", "preview", "receivedAt",
                    *autotags.DELIVERY_PROPERTIES]
#: The person's own addresses (identities) are read again after this long.
IDENTITIES_S = 900.0
#: Types re-read after a reconnect: type -> capability.
RESYNC_TYPES: dict[str, str] = {
    "Mailbox": MAIL,
    "Email": MAIL,
    "Thread": MAIL,
    "EmailSubmission": "urn:ietf:params:jmap:submission",
    "Identity": "urn:ietf:params:jmap:submission",
    "Calendar": CALENDARS,
    "CalendarEvent": CALENDARS,
    "AddressBook": "urn:ietf:params:jmap:contacts",
    "ContactCard": "urn:ietf:params:jmap:contacts",
}

WantedSource = Callable[[], "Iterable[str] | Awaitable[Iterable[str]]"]
PrefsSource = Callable[[str], "Mapping[str, Any] | None"]


def _nobody() -> Iterable[str]:
    return ()


def _no_prefs(_username: str) -> Mapping[str, Any] | None:
    return None


def notify(username: str, **kwargs: Any) -> None:
    """``aird.next.live.notify`` (in-tab notice, and the push when ``push=True``); failures are logged."""
    try:
        next_live.notify(username, **kwargs)
    except Exception:
        logger.warning("mail notification for %s failed", username, exc_info=True)


# -- URLs the notifications open (the web app's routes; see the report) ----------


def email_url(account_id: str, email_id: str) -> str:
    return f"/mail?account={quote(account_id, safe='')}&email={quote(email_id, safe='')}"


def event_url(account_id: str, event_id: str) -> str:
    return f"/calendar?account={quote(account_id, safe='')}&event={quote(event_id, safe='')}"


# -- event stream parsing ------------------------------------------------------


class SseParser:
    """Server-sent events, fed in chunks; returns ``(event, data)`` pairs."""

    def __init__(self, max_bytes: int = MAX_EVENT_BYTES) -> None:
        self.max_bytes = max_bytes
        self._buf = bytearray()

    def feed(self, chunk: bytes) -> list[tuple[str, str]]:
        self._buf.extend(chunk)
        if b"\r" in self._buf:
            self._buf = bytearray(self._buf.replace(b"\r\n", b"\n"))
        out: list[tuple[str, str]] = []
        while True:
            end = self._buf.find(b"\n\n")
            if end < 0:
                break
            block = bytes(self._buf[:end])
            del self._buf[: end + 2]
            event, data = "message", []
            for line in block.decode("utf-8", "replace").split("\n"):
                if not line or line.startswith(":"):
                    continue
                name, _, value = line.partition(":")
                if value.startswith(" "):
                    value = value[1:]
                if name == "event":
                    event = value
                elif name == "data":
                    data.append(value)
            if data:
                out.append((event, "\n".join(data)))
        if len(self._buf) > self.max_bytes:
            raise ValueError("event stream message too large")
        return out


# -- preferences --------------------------------------------------------------------


def _clock_minutes(text: Any) -> int | None:
    if not isinstance(text, str) or len(text) != 5 or text[2] != ":":
        return None
    try:
        hours, minutes = int(text[:2]), int(text[3:])
    except ValueError:
        return None
    if not (0 <= hours < 24 and 0 <= minutes < 60):
        return None
    return hours * 60 + minutes


def in_quiet_hours(prefs: Mapping[str, Any] | None, now: datetime | None = None) -> bool:
    """``quietHours: {"start": "22:00", "end": "07:00", "timeZone": "Asia/Kolkata"}``."""
    quiet = (prefs or {}).get("quietHours")
    if not isinstance(quiet, Mapping):
        return False
    start, end = _clock_minutes(quiet.get("start")), _clock_minutes(quiet.get("end"))
    if start is None or end is None or start == end:
        return False
    moment = now or datetime.now(timezone.utc)
    zone_name = quiet.get("timeZone")
    if isinstance(zone_name, str) and zone_name:
        try:
            from zoneinfo import ZoneInfo

            moment = moment.astimezone(ZoneInfo(zone_name))
        except Exception:
            pass
    minute = moment.hour * 60 + moment.minute
    if start < end:
        return start <= minute < end
    return minute >= start or minute < end


def _muted(prefs: Mapping[str, Any] | None, account_id: str, mailbox_ids: Iterable[str] = ()) -> bool:
    prefs = prefs or {}
    if account_id in (prefs.get("mutedAccounts") or ()):
        return True
    muted_boxes = set(prefs.get("mutedMailboxes") or ())
    return any(box in muted_boxes for box in mailbox_ids)


# -- the bridge ---------------------------------------------------------------------


@dataclass
class _Stream:
    username: str
    state: str = "starting"
    task: asyncio.Task | None = None
    stream: Any = None
    stopping: bool = False
    unauthorized: bool = False
    failures: int = 0
    starts: int = 0
    opened_at: float | None = None
    last_activity: float = 0.0
    next_try: float = 0.0
    retry_at: float | None = None
    last_error: str = ""
    events: int = 0
    mailboxes: dict[str, tuple[str, dict[str, dict[str, Any]]]] = field(default_factory=dict)
    notified: OrderedDict = field(default_factory=OrderedDict)
    new_mail_lock: asyncio.Lock | None = None
    #: Accounts that are the person's own (not shared mailboxes), from the session.
    personal: frozenset[str] = frozenset()
    primary: str = ""
    #: The person's addresses (identities), and when they were read.
    addresses: frozenset[str] = frozenset()
    addresses_at: float = 0.0


class Bridge:
    def __init__(
        self,
        *,
        wanted: WantedSource | None = None,
        prefs: PrefsSource | None = None,
        clock: Callable[[], float] = time.monotonic,
        rand: Callable[[], float] = random.random,
    ) -> None:
        self.wanted_source = wanted
        self.prefs_source = prefs
        self.clock = clock
        self.rand = rand
        self.streams: dict[str, _Stream] = {}
        self.events = 0

    # sources (module-level setters apply when none was given here)

    async def _wanted(self) -> list[str]:
        source = self.wanted_source or _wanted_source
        found = source()
        if inspect.isawaitable(found):
            found = await found
        out: list[str] = []
        for name in found or ():
            if isinstance(name, str) and name and name not in out:
                out.append(name)
            if len(out) >= MAX_STREAMS:
                break
        return out

    def _prefs(self, username: str) -> Mapping[str, Any]:
        try:
            found = (self.prefs_source or _prefs_source)(username)
        except Exception:
            logger.warning("mail notification preferences of %s could not be read", username, exc_info=True)
            found = None
        return found if isinstance(found, Mapping) else {}

    @staticmethod
    def allowed() -> bool:
        return flags.enabled(flags.MAIL_LIVE) and staging.stalwart_allowed()

    # reconcile

    async def reconcile(self) -> None:
        if not self.allowed():
            self.stop_all()
            return
        wanted = await self._wanted()
        keep = set(wanted)
        for username in list(self.streams):
            if username not in keep:
                self.stop(username)
                self.streams.pop(username, None)
        now = self.clock()
        for username in wanted:
            st = self.streams.get(username)
            if st is not None and st.task is not None and not st.task.done():
                continue
            if st is not None and now < st.next_try:
                continue
            first = st is None
            if st is None:
                st = _Stream(username)
                self.streams[username] = st
            st.stopping = False
            st.unauthorized = False
            st.state = "starting"
            st.starts += 1
            delay = self.rand() * START_SPREAD_S if first else 0.0
            st.task = asyncio.ensure_future(self._run(st, delay))
        self.save_status()

    def stop(self, username: str) -> None:
        st = self.streams.get(username)
        if st is None:
            return
        st.stopping = True
        st.state = "stopped"
        rawhttp.close_quietly(st.stream)
        if st.task is not None and not st.task.done():
            st.task.cancel()

    def stop_all(self) -> None:
        for username in list(self.streams):
            self.stop(username)
        self.streams.clear()

    # one person's stream

    async def _run(self, st: _Stream, delay: float) -> None:
        conn = mail_db.conn()
        try:
            if delay > 0:
                await asyncio.sleep(delay)
            while not st.stopping:
                if not self.allowed():
                    st.state = "paused"
                    return
                try:
                    cred = await creds.get(conn, st.username) if conn is not None else None
                except creds.CredentialError as exc:
                    st.state = exc.code
                    st.last_error = exc.detail
                    st.next_try = self.clock() + RECHECK_S
                    return
                if cred is None:
                    st.state = "no_database"
                    st.next_try = self.clock() + RECHECK_S
                    return
                opened = self.clock()
                try:
                    await self._stream_once(st, cred, conn)
                    st.last_error = "stream closed"
                except upstream.Unauthorized:
                    creds.reject(conn, cred, source="live")
                    upstream.sessions.drop(st.username)
                    st.state = "credential_rejected"
                    st.last_error = "the mail server refused the service password"
                    st.next_try = self.clock() + RECHECK_S
                    return
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    st.last_error = (str(exc) or type(exc).__name__)[:200]
                    mail_db.record_event(conn, "live", "stream_failed", username=st.username, detail=st.last_error)
                if st.stopping:
                    return
                if self.clock() - opened >= STABLE_S:
                    st.failures = 0
                st.failures += 1
                wait = min(BACKOFF_MAX_S, BACKOFF_BASE_S * 2 ** (st.failures - 1)) * (0.5 + self.rand())
                st.state = "waiting"
                st.retry_at = time.time() + wait
                await asyncio.sleep(wait)
                st.retry_at = None
        except asyncio.CancelledError:
            st.state = "stopped"
        finally:
            rawhttp.close_quietly(st.stream)
            st.stream = None

    async def _stream_once(self, st: _Stream, cred: creds.Credential, conn: Any) -> None:
        session = await upstream.sessions.get(cred)  # also checks the password before the long request
        accounts.remember(conn, st.username, session)
        st.personal = frozenset(
            str(a) for a, info in (session.get("accounts") or {}).items() if isinstance(info, Mapping) and info.get("isPersonal"))
        st.primary = str((session.get("primaryAccounts") or {}).get(MAIL) or "")
        await self._resync(st, cred, conn, session)
        url = upstream.checked_base() + EVENTSOURCE_PATH
        headers = {
            "Authorization": cred.authorization(),
            "Accept": "text/event-stream",
            "Cache-Control": "no-cache",
            "User-Agent": "Aird-mail-live/1",
        }
        parser = SseParser()
        code = {"value": 0}

        def on_headers(status: int, _headers: Any) -> None:
            code["value"] = status
            st.last_activity = self.clock()
            if status == 200:
                st.state = "open"
                st.opened_at = time.time()

        async def on_data(chunk: bytes) -> None:
            st.last_activity = self.clock()
            if code["value"] != 200:
                return
            for event, data in parser.feed(chunk):
                await self._on_event(st, cred, conn, event, data)
                if st.unauthorized:
                    rawhttp.close_quietly(st.stream)
                    return

        stream, connection = await rawhttp.open_get(url, headers, verify=upstream.verify_tls(url))
        st.stream = stream
        st.last_activity = self.clock()
        delegate = rawhttp.Response(on_headers, on_data)
        watchdog = asyncio.ensure_future(self._watch(st, stream))
        try:
            await rawhttp.read(connection, delegate)
        except Exception:
            if st.unauthorized:
                raise upstream.Unauthorized(cred) from None
            raise
        finally:
            watchdog.cancel()
            rawhttp.close_quietly(stream)
            st.stream = None
        if delegate.code == 401 or st.unauthorized:
            raise upstream.Unauthorized(cred)
        if delegate.code != 200:
            raise upstream.UpstreamError("unavailable", f"event source answered {delegate.code}", delegate.code)

    async def _watch(self, st: _Stream, stream: Any) -> None:
        while not stream.closed():
            await asyncio.sleep(WATCH_EVERY_S)
            if st.stopping or not self.allowed() or self.clock() - st.last_activity > IDLE_S:
                if not st.stopping and self.allowed():
                    st.last_error = "no data from the event stream"
                rawhttp.close_quietly(stream)
                return

    # events

    async def _on_event(self, st: _Stream, cred: creds.Credential, conn: Any, event: str, data: str) -> None:
        try:
            obj = json.loads(data)
        except ValueError:
            return
        if not isinstance(obj, dict):
            return
        kind = obj.get("@type")
        try:
            if kind == "StateChange":
                st.events += 1
                self.events += 1
                await self._state_change(st, cred, conn, obj.get("changed"))
            elif kind == "CalendarAlert":
                st.events += 1
                self.events += 1
                await self._calendar_alert(st, cred, conn, obj)
        except upstream.Unauthorized:
            st.unauthorized = True
        except Exception:
            logger.warning("mail live event for %s was not handled", st.username, exc_info=True)

    async def _state_change(self, st: _Stream, cred: creds.Credential, conn: Any, changed: Any) -> None:
        if not isinstance(changed, Mapping):
            return
        for account_id, types in changed.items():
            if not isinstance(types, Mapping) or not upstream.ID_RE.match(str(account_id)):
                continue
            new = {str(k): str(v) for k, v in types.items() if isinstance(v, str) and len(v) <= 256}
            old = load_states(conn, st.username, account_id)
            diff = {k: v for k, v in new.items() if old.get(k) != v}
            if not diff:
                continue
            save_states(conn, st.username, account_id, {**old, **new})
            next_live.publish_state(st.username, f"mail:{account_id}", diff, account_id=account_id)
            if "EmailDelivery" in diff:
                await self._new_mail(st, cred, account_id, old.get("Email"), new.get("Mailbox"))

    async def _resync(self, st: _Stream, cred: creds.Credential, conn: Any, session: Mapping[str, Any]) -> None:
        """On (re)connect: store each account's states, and publish what moved while no stream was open.

        Knowing the Email state from the start is what lets the first new mail be
        found with ``Email/changes``.
        """
        stored = load_all_states(conn, st.username)
        primary = str((session.get("primaryAccounts") or {}).get(MAIL) or "")
        ordered = sorted(session.get("accounts") or {}, key=lambda a: (a != primary, a not in stored, a))
        for account_id in ordered[:RESYNC_ACCOUNTS]:
            caps = ((session.get("accounts") or {}).get(account_id) or {}).get("accountCapabilities") or {}
            types = [t for t, cap in RESYNC_TYPES.items() if cap in caps]
            if not types:
                continue
            using = sorted({RESYNC_TYPES[t] for t in types})
            calls = [[f"{t}/get", {"accountId": account_id, "ids": []}, t] for t in types]
            try:
                answers = await upstream.call(cred, using, calls)
            except upstream.Unauthorized:
                raise
            except upstream.UpstreamError:
                continue
            new: dict[str, str] = {}
            for name, args, call_id in answers:
                if name != "error" and isinstance(args, dict) and isinstance(args.get("state"), str):
                    new[call_id] = args["state"]
            old = stored.get(account_id)
            if old is None:
                if new:
                    save_states(conn, st.username, account_id, new)
                continue
            diff = {k: v for k, v in new.items() if old.get(k) != v}
            if diff:
                save_states(conn, st.username, account_id, {**old, **new})
                next_live.publish_state(st.username, f"mail:{account_id}", diff, account_id=account_id)

    async def _mailboxes(self, st: _Stream, cred: creds.Credential, account_id: str,
                         state: str | None) -> dict[str, dict[str, Any]]:
        cached = st.mailboxes.get(account_id)
        if cached is not None and state and cached[0] == state:
            return cached[1]
        answer = await upstream.call(cred, [MAIL], [
            ["Mailbox/get", {"accountId": account_id, "ids": None,
                             "properties": ["id", "role", "name", "unreadEmails"]}, "m"],
        ])
        result = upstream.result(answer, "m")
        boxes = {str(b.get("id")): b for b in result.get("list") or [] if isinstance(b, dict)}
        st.mailboxes[account_id] = (str(result.get("state") or state or ""), boxes)
        return boxes

    async def _new_mail(self, st: _Stream, cred: creds.Credential, account_id: str, since: str | None,
                        mailbox_state: str | None) -> None:
        prefs = self._prefs(st.username)
        # Automatic tags and mentions don't depend on the new-mail alert settings.
        alerts = not (_muted(prefs, account_id) or prefs.get("mail") is False)
        if st.new_mail_lock is None:
            st.new_mail_lock = asyncio.Lock()
        async with st.new_mail_lock:
            boxes = await self._mailboxes(st, cred, account_id, mailbox_state)
            emails = await self._recent_emails(cred, account_id, since, boxes)
            seen = st.notified.setdefault(account_id, OrderedDict())
            new = [e for e in emails if str(e.get("id") or "") and str(e.get("id")) not in seen]
            mine = await self._my_addresses(st, cred, new)
            mentioned = await self._tag(st, cred, account_id, new, boxes, mine)
            if not flags.enabled(flags.REFERENCES):
                mentioned = set()
            inbox_only = prefs.get("inboxOnly", True) is not False
            skip_roles = {"junk", "trash", "sent", "drafts", "archive"}
            now = time.time()
            fresh: list[dict[str, Any]] = []
            for email in new:
                email_id = str(email.get("id") or "")
                keywords = email.get("keywords") or {}
                box_ids = [str(b) for b in (email.get("mailboxIds") or {})]
                roles = {str((boxes.get(b) or {}).get("role") or "") for b in box_ids}
                if keywords.get("$seen") or keywords.get("$draft"):
                    continue
                if email_id in mentioned:
                    # A mention is announced from any folder but junk, trash and the like.
                    if roles & skip_roles:
                        continue
                else:
                    if inbox_only and "inbox" not in roles:
                        continue
                    if not inbox_only and roles & skip_roles:
                        continue
                    if _muted(prefs, account_id, box_ids):
                        continue
                received = _parse_utc(email.get("receivedAt"))
                if received is None or now - received > NOTIFY_WINDOW_S:
                    continue
                fresh.append(email)
            for email in fresh:
                seen[str(email["id"])] = True
            while len(seen) > REMEMBER_IDS:
                seen.popitem(last=False)
            if not fresh:
                return
            badge = _inbox_unread(boxes)
            quiet = in_quiet_hours(prefs) or prefs.get("push") is False
            mentions = [e for e in fresh if str(e["id"]) in mentioned]
            rest = [e for e in fresh if str(e["id"]) not in mentioned]
            if alerts:
                for email in mentions:
                    self._notify_email(st.username, account_id, email, badge=badge, push=not quiet, mention=True)
                if len(rest) > MAX_PUSH_PER_BATCH:
                    self._notify_many(st.username, account_id, rest, badge=badge, push=not quiet)
                else:
                    for email in rest:
                        self._notify_email(st.username, account_id, email, badge=badge, push=not quiet)
            if mentions and flags.enabled(flags.REFERENCES):
                with autotags.database() as db:
                    for email in mentions:
                        # Pushed here only when the new-mail alert didn't (mail alerts off), never for a muted account.
                        autotags.note_mention(db, st.username, account_id, email,
                                              alerted=alerts or _muted(prefs, account_id))

    async def _my_addresses(self, st: _Stream, cred: creds.Credential, emails: list[dict[str, Any]]) -> frozenset[str]:
        """The person's addresses: their mailbox, their login and their identities (read when a mail mentions anyone)."""
        from aird.mail.address import mailbox_address

        base = {a.lower() for a in (mailbox_address(st.username) or "", cred.login) if a and "@" in a}
        wanted = any(e.get(autotags.MENTIONS_HEADER) for e in emails)
        if wanted and st.primary and (not st.addresses_at or time.monotonic() - st.addresses_at > IDENTITIES_S):
            try:
                answer = await upstream.call(cred, [MAIL, "urn:ietf:params:jmap:submission"], [
                    ["Identity/get", {"accountId": st.primary, "properties": ["email"]}, "i"],
                ])
                found = upstream.result(answer, "i").get("list") or []
                st.addresses = frozenset(
                    str(i.get("email") or "").strip().lower() for i in found if isinstance(i, Mapping) and i.get("email"))
                st.addresses_at = time.monotonic()
            except upstream.Unauthorized:
                raise
            except upstream.UpstreamError:
                logger.info("mail live: identities of %s could not be read", st.username)
        return frozenset(base | st.addresses)

    async def _tag(self, st: _Stream, cred: creds.Credential, account_id: str, emails: list[dict[str, Any]],
                   boxes: Mapping[str, Mapping[str, Any]], mine: frozenset[str]) -> set[str]:
        """Automatic tags on new mail (and their keywords in the person's own account); returns the ids that mention them."""
        mentioned: set[str] = set()
        clean: list[dict[str, Any]] = []
        junk: list[dict[str, Any]] = []
        for email in emails:
            roles = {str((boxes.get(str(b)) or {}).get("role") or "") for b in (email.get("mailboxIds") or {})}
            if roles & autotags.SKIP_ROLES or (email.get("keywords") or {}).get("$draft"):
                continue
            # Anyone can write the header: junk never mentions you.
            if {"junk", "trash"} & roles:
                junk.append(email)
                continue
            clean.append(email)
            if autotags.mentions(email, mine):
                mentioned.add(str(email.get("id")))
        if not clean and not junk:
            return mentioned
        try:
            personal = account_id in st.personal
            with autotags.database() as db:
                patches = autotags.tag_delivered(db, st.username, account_id, clean, mine, personal=personal)
                patches.update(autotags.tag_delivered(db, st.username, account_id, junk, (), personal=personal))
            await autotags.set_keywords(cred, account_id, patches)
        except upstream.Unauthorized:
            raise
        except Exception:
            logger.warning("mail live: automatic tags for %s were not set", st.username, exc_info=True)
        return mentioned

    async def _recent_emails(self, cred: creds.Credential, account_id: str, since: str | None,
                             boxes: Mapping[str, Mapping[str, Any]]) -> list[dict[str, Any]]:
        if since:
            answer = await upstream.call(cred, [MAIL], [
                ["Email/changes", {"accountId": account_id, "sinceState": since, "maxChanges": 100}, "c"],
                ["Email/get", {"accountId": account_id, "properties": EMAIL_PROPERTIES,
                               "bodyProperties": autotags.BODY_PROPERTIES,
                               "#ids": {"resultOf": "c", "name": "Email/changes", "path": "/created"}}, "g"],
            ])
            changes = next((a for n, a, c in answer if c == "c"), {})
            if not (isinstance(changes, dict) and changes.get("type") == "cannotCalculateChanges"):
                try:
                    return list(upstream.result(answer, "g").get("list") or [])
                except upstream.UpstreamError:
                    pass
        inbox = next((b for b, info in boxes.items() if info.get("role") == "inbox"), None)
        if inbox is None:
            return []
        after = (datetime.now(timezone.utc) - timedelta(seconds=NOTIFY_WINDOW_S)).strftime("%Y-%m-%dT%H:%M:%SZ")
        answer = await upstream.call(cred, [MAIL], [
            ["Email/query", {"accountId": account_id, "filter": {"inMailbox": inbox, "after": after},
                             "sort": [{"property": "receivedAt", "isAscending": False}], "limit": 20}, "q"],
            ["Email/get", {"accountId": account_id, "properties": EMAIL_PROPERTIES,
                           "bodyProperties": autotags.BODY_PROPERTIES,
                           "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"}}, "g"],
        ])
        return list(upstream.result(answer, "g").get("list") or [])

    def _notify_email(self, username: str, account_id: str, email: Mapping[str, Any], *, badge: int | None,
                      push: bool, mention: bool = False) -> None:
        email_id = str(email["id"])
        sender = (email.get("from") or [{}])[0] if isinstance(email.get("from"), list) else {}
        sender = sender if isinstance(sender, Mapping) else {}
        title = str(sender.get("name") or sender.get("email") or "New mail")[:256]
        subject = str(email.get("subject") or "(no subject)")
        preview = e2ee_push.preview_for(email, str(email.get("preview") or ""))
        body = (subject + ("\n" + preview if preview else ""))[:1024]
        if mention:
            # "Ravi mentioned you: Lunch?", then the first lines.
            title = autotags.mention_title(email)[0]
            body = preview[:1024]
        notify(
            username, kind="mail.new", title=title, body=body, url=email_url(account_id, email_id),
            tag=f"mail:{account_id}:{email.get('threadId') or email_id}"[:128],
            entity={"kind": "mail.email", "id": email_id, "accountId": account_id, "title": subject[:512]},
            push=push, buttons=push_actions.buttons_for(account_id, email_id) if push else (), badge=badge,
        )

    def _notify_many(self, username: str, account_id: str, emails: list[dict[str, Any]], *, badge: int | None,
                     push: bool) -> None:
        senders: list[str] = []
        for email in emails:
            first = (email.get("from") or [{}])[0] if isinstance(email.get("from"), list) else {}
            name = str((first or {}).get("name") or (first or {}).get("email") or "")
            if name and name not in senders:
                senders.append(name)
        body = ", ".join(senders[:5])[:1024]
        notify(username, kind="mail.new", title=f"{len(emails)} new messages", body=body or None,
               url=f"/mail?account={quote(account_id, safe='')}", tag=f"mail:{account_id}:batch", push=push,
               badge=badge)

    async def _calendar_alert(self, st: _Stream, cred: creds.Credential, conn: Any, alert: Mapping[str, Any]) -> None:
        account_id = str(alert.get("accountId") or "")
        event_id = str(alert.get("calendarEventId") or "")
        if not upstream.ID_RE.match(account_id) or not upstream.ID_RE.match(event_id):
            return
        prefs = self._prefs(st.username)
        if prefs.get("calendarAlerts") is False:
            return
        key = f"{account_id}/{event_id}/{alert.get('recurrenceId') or ''}/{alert.get('alertId') or ''}"
        seen = st.notified.setdefault("@alerts", OrderedDict())
        if key in seen:
            return
        seen[key] = True
        while len(seen) > REMEMBER_IDS:
            seen.popitem(last=False)
        answer = await upstream.call(cred, [CALENDARS], [
            ["CalendarEvent/get", {"accountId": account_id, "ids": [event_id],
                                   "properties": ["id", "title", "start", "timeZone", "showWithoutTime",
                                                  "duration", "locations"]}, "e"],
        ])
        found = upstream.result(answer, "e").get("list") or []
        event = found[0] if found and isinstance(found[0], dict) else {}
        title = str(event.get("title") or "Event")[:256]
        notify(
            st.username, kind="calendar.alert", title=title,
            body=describe_start(event, alert.get("recurrenceId")) or None, url=event_url(account_id, event_id),
            tag=f"calendar:{account_id}:{event_id}"[:128],
            entity={"kind": "calendar.event", "id": event_id, "accountId": account_id, "title": title},
            push=not (in_quiet_hours(prefs) or prefs.get("push") is False), push_ttl=ALERT_PUSH_TTL_S,
        )

    # status

    def snapshot(self) -> dict[str, Any]:
        counts: dict[str, int] = {}
        people = []
        for st in self.streams.values():
            counts[st.state] = counts.get(st.state, 0) + 1
            if len(people) < 200:
                people.append({
                    "username": st.username, "state": st.state, "failures": st.failures, "starts": st.starts,
                    "openedAt": st.opened_at, "retryAt": st.retry_at, "events": st.events,
                    "lastError": st.last_error,
                })
        return {"at": time.time(), "streams": counts, "people": people, "events": self.events}

    def save_status(self) -> None:
        mail_db.save_status(mail_db.conn(), "live", self.snapshot())


def _parse_utc(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _inbox_unread(boxes: Mapping[str, Mapping[str, Any]]) -> int | None:
    for info in boxes.values():
        if info.get("role") == "inbox" and isinstance(info.get("unreadEmails"), int):
            return max(0, int(info["unreadEmails"]))
    return None


def describe_start(event: Mapping[str, Any], recurrence_id: Any = None) -> str:
    start = recurrence_id if isinstance(recurrence_id, str) and recurrence_id else event.get("start")
    if not isinstance(start, str) or not start:
        return ""
    if event.get("showWithoutTime"):
        return f"All day, {start[:10]}"
    zone = event.get("timeZone")
    when = start[:16].replace("T", " ")
    return f"Starts {when}" + (f" ({zone})" if isinstance(zone, str) and zone else "")


# -- stored states ------------------------------------------------------------------


def load_states(conn: Any, username: str, account_id: str) -> dict[str, str]:
    if conn is None:
        return {}
    mail_db.ready(conn)
    row = conn.execute(
        "SELECT states FROM mail_live_state WHERE username = ? AND account_id = ?", (username, account_id)
    ).fetchone()
    if not row:
        return {}
    try:
        data = json.loads(row[0])
    except ValueError:
        return {}
    return {str(k): str(v) for k, v in data.items()} if isinstance(data, dict) else {}


def load_all_states(conn: Any, username: str) -> dict[str, dict[str, str]]:
    if conn is None:
        return {}
    mail_db.ready(conn)
    out: dict[str, dict[str, str]] = {}
    for account_id, states in conn.execute(
        "SELECT account_id, states FROM mail_live_state WHERE username = ?", (username,)
    ).fetchall():
        try:
            data = json.loads(states)
        except ValueError:
            continue
        if isinstance(data, dict):
            out[str(account_id)] = {str(k): str(v) for k, v in data.items()}
    return out


def save_states(conn: Any, username: str, account_id: str, states: Mapping[str, str]) -> None:
    if conn is None:
        return
    mail_db.ready(conn)
    conn.execute(
        "INSERT INTO mail_live_state (username, account_id, states, updated_at) VALUES (?, ?, ?, ?) "
        "ON CONFLICT(username, account_id) DO UPDATE SET states = excluded.states, updated_at = excluded.updated_at",
        (username, account_id, json.dumps(dict(states), separators=(",", ":")), time.time()),
    )
    conn.commit()


# -- wiring -------------------------------------------------------------------------

_wanted_source: WantedSource = _nobody
_prefs_source: PrefsSource = _no_prefs


def set_wanted_source(source: WantedSource | None) -> None:
    """Who gets a stream: usernames the Mail plugin is on for. Default: nobody."""
    global _wanted_source
    _wanted_source = source or _nobody


def set_prefs_source(source: PrefsSource | None) -> None:
    """Each person's notification preferences (see :func:`in_quiet_hours`, :func:`_muted`)."""
    global _prefs_source
    _prefs_source = source or _no_prefs


bridge = Bridge()


def _authorize(username: str, scope: str | None) -> bool:
    if scope is None:
        return True
    return accounts.can_reach(mail_db.conn(), username, scope)


AREA = next_live.TopicArea("mail", _authorize, flag=flags.MAIL_LIVE, plugin=PLUGIN)


def live_areas() -> list[next_live.TopicArea]:
    return [AREA]


def jobs() -> list[Job]:
    return [Job(JOB_NAME, flags.MAIL_LIVE, RECONCILE_S, bridge.reconcile, first_delay_s=15.0, jitter=0.2,
                uses_stalwart=True)]
