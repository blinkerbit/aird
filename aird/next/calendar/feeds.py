"""ICS feeds: calendars that follow a URL, and one-time import from a URL.

A subscription (a ``calendar_subscriptions`` row) belongs to one person and fills
one of their calendars: by default one Aird makes for it, with
``includeInAvailability: "none"`` so feed events never block booking slots.
Refreshes run on the timer queue (kind ``calendar.feed_refresh``, worker 0, flag
``next_timers``). Each run ends by deferring its own timer to the next refresh,
so one timer row per feed lives on. A refresh:

1. fetches the URL through ``aird/net/safe_fetch.py`` (public addresses only,
   size and time caps), conditionally (ETag / Last-Modified). A 304, or the same
   bytes as last time, means nothing to do;
2. uploads the bytes as the person and lets Stalwart parse them
   (``CalendarEvent/parse``). The parse maps Windows zone names to IANA ones and
   merges moved instances into their event;
3. keeps one event per UID, because an account holds one event per UID.
   Instances that came without their event are merged into one here;
4. compares each event with what the last refresh wrote. ``calendar_feed_events``
   holds UID → event id and a digest of the content that ignores DTSTAMP churn.
   Dropped and changed events are destroyed; new and changed ones are created,
   as the person, with ``sendSchedulingMessages: false`` and no alerts. Aird
   never touches events it did not write.

A UID the person already has elsewhere in the account cannot be stored twice
(an invitation, or a second subscription to the same feed). It is left alone and
counted in ``skippedCount``.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlsplit

from aird.next import flags
from aird.next.calendar import db
from aird.next.calendar.jmap import CALENDARS, JmapError, PersonJmap, Session
from aird.next.core.http import ApiError

logger = logging.getLogger(__name__)

REFRESH_KIND = "calendar.feed_refresh"
#: Proposed to the foundation; unknown flags are off, so feeds stay off until it is added and switched on.
FLAG = getattr(flags, "CALENDAR_FEEDS", "calendar_feeds")
PLUGIN = "calendar"
PARSE = "urn:ietf:params:jmap:calendars:parse"
BLOB = "urn:ietf:params:jmap:blob"

MAX_FEED_BYTES = 8 * 1024 * 1024
FETCH_TIMEOUT_S = 20.0
MAX_FEED_EVENTS = 5000
MAX_SUBSCRIPTIONS = 25
REFRESH_MINUTES = (60, 10080)
DEFAULT_REFRESH_MINUTES = 1440
REFRESH_NOW_EVERY_S = 60
#: A run stops writing after this long and continues shortly (the queue allows 120 s).
RUN_BUDGET_S = 75.0
SET_CHUNK = 200
NAME_MAX = 100
ERROR_RETRY = timedelta(minutes=15)
CREATE_LIMIT = (20, 3600)
IMPORT_LIMIT = (30, 3600)

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
_URL_PROBLEMS = frozenset(  # the person's URL is at fault (also after a redirect): 400, not 502
    {"bad_url", "noncanonical_ip", "bad_scheme", "bad_port", "userinfo", "blocked_address", "too_many_redirects", "not_icalendar"}
)


class FeedError(Exception):
    """A feed could not be read or written; ``code`` is short and safe to store and show."""

    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


# ------------------------------------------------------------------- plumbing

_fetcher: Any = None
_jmap: PersonJmap | None = None
_clock: Callable[[], datetime] | None = None
_executor: ThreadPoolExecutor | None = None
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def use(*, fetcher: Any = None, jmap: PersonJmap | None = None, clock: Callable[[], datetime] | None = None) -> None:
    """Swap the fetcher, JMAP client or clock (tests and staging checks); no arguments restores all."""
    global _fetcher, _jmap, _clock
    _fetcher, _jmap, _clock = fetcher, jmap, clock


def fetcher() -> Any:
    if _fetcher is not None:
        return _fetcher
    from aird.net.safe_fetch import default_fetcher

    return default_fetcher()


def person_jmap() -> PersonJmap:
    global _jmap
    if _jmap is None:
        _jmap = PersonJmap()
    return _jmap


def now() -> datetime:
    return _clock() if _clock is not None else datetime.now(UTC)


async def in_thread(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Run blocking work (SQLite, JMAP) off the IO loop."""
    global _executor
    if _executor is None:
        _executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="aird-calendar-feeds")
    return await asyncio.get_running_loop().run_in_executor(_executor, lambda: fn(*args, **kwargs))


def iso(moment: datetime) -> str:
    return moment.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return moment if moment.tzinfo else moment.replace(tzinfo=UTC)


def _chunks(items: list[Any], size: int) -> Iterator[list[Any]]:
    for start in range(0, len(items), max(1, size)):
        yield items[start : start + size]


def host_of(url: str) -> str:
    """The URL's host, for logs (feed URLs often carry a secret token)."""
    try:
        return urlsplit(url).hostname or "?"
    except ValueError:
        return "?"


# ------------------------------------------------------------------ fetching


def normalize_url(value: Any) -> str:
    """The feed URL to store: http or https (webcal becomes https), checked like every fetch."""
    if not isinstance(value, str) or not value.strip():
        raise FeedError("bad_url")
    text = value.strip()
    lowered = text.lower()
    for prefix in ("webcal://", "webcals://"):
        if lowered.startswith(prefix):
            text = "https://" + text[len(prefix) :]
            break
    from aird.net import safe_fetch

    try:
        check = getattr(fetcher(), "check_url", None)
        target = check(text) if callable(check) else safe_fetch.parse_target(text)
    except safe_fetch.FetchError as exc:
        raise FeedError(exc.code) from None
    return str(target.url)


@dataclass(frozen=True)
class Fetched:
    body: bytes
    etag: str | None = None
    last_modified: str | None = None

    @property
    def content_hash(self) -> str:
        return hashlib.sha256(self.body).hexdigest()


def looks_like_icalendar(body: bytes) -> bool:
    head = body[:4096].lstrip(b"\xef\xbb\xbf\r\n\t ")
    return head[:15].upper() == b"BEGIN:VCALENDAR"


def _header(headers: Any, name: str) -> str | None:
    value = headers.get(name) if headers is not None else None
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if 0 < len(value) <= 200 else None


async def fetch_feed(url: str, *, etag: str | None = None, last_modified: str | None = None) -> Fetched | None:
    """The feed's bytes; None when the server says nothing changed (304). Raises :class:`FeedError`."""
    from aird.net import safe_fetch

    headers = {"Accept": "text/calendar, text/plain;q=0.5, */*;q=0.1"}
    if etag:
        headers["If-None-Match"] = etag
    if last_modified:
        headers["If-Modified-Since"] = last_modified
    try:
        result = await fetcher().fetch(url, headers=headers, max_bytes=MAX_FEED_BYTES, timeout_s=FETCH_TIMEOUT_S)
    except safe_fetch.FetchError as exc:
        raise FeedError(exc.code) from None
    if result.status == 304 and (etag or last_modified):
        return None
    if result.status != 200:
        raise FeedError(f"http_{int(result.status)}")
    if not looks_like_icalendar(result.body):
        raise FeedError("not_icalendar")
    return Fetched(bytes(result.body), _header(result.headers, "ETag"), _header(result.headers, "Last-Modified"))


# ------------------------------------------------------- events from a feed

#: Dropped from parsed events: server-set, Stalwart's raw iCalendar, scheduling and alerts.
_DROP = frozenset(
    {
        "id", "baseEventId", "blobId", "iCalendar", "isDraft", "isOrigin", "mayInviteSelf", "mayInviteOthers",
        "hideAttendees", "method", "calendarIds", "alerts", "useDefaultAlerts", "recurrenceIdTimeZone",
    }
)
_PATCH_DROP = frozenset({"alerts", "useDefaultAlerts", "iCalendar", "updated", "created", "calendarIds"})
#: Not compared or patched per instance.
_SERIES = frozenset(
    {
        "uid", "recurrenceRule", "recurrenceRules", "excludedRecurrenceRules", "recurrenceOverrides", "recurrenceId",
        "recurrenceIdTimeZone", "@type", "version", "updated", "created", "sequence", "prodId", "calendarIds",
        "useDefaultAlerts",
    }
)
#: Feeds often stamp every event with the time of the download (DTSTAMP).
_UNSTABLE = ("updated", "created")


def _clean_patch(patch: Any) -> dict[str, Any]:
    if not isinstance(patch, Mapping):
        return {}
    return {str(path): value for path, value in patch.items() if str(path).lstrip("/").split("/", 1)[0] not in _PATCH_DROP}


def clean_event(event: Mapping[str, Any]) -> dict[str, Any]:
    """A parsed event made ready to store: no nulls, server-set parts, alerts or scheduling."""
    out = {str(key): value for key, value in event.items() if value is not None and key not in _DROP}
    overrides = out.pop("recurrenceOverrides", None)
    if isinstance(overrides, Mapping) and overrides:
        out["recurrenceOverrides"] = {str(key): _clean_patch(patch) for key, patch in overrides.items()}
    return out


def instance_patch(base: Mapping[str, Any], instance: Mapping[str, Any]) -> dict[str, Any]:
    """The override patch that turns *base* into *instance*."""
    patch = {key: value for key, value in instance.items() if key not in _SERIES and base.get(key) != value}
    patch.update({key: None for key in base if key not in instance and key not in _SERIES})
    return patch


def events_by_uid(parsed: list[Any]) -> tuple[dict[str, dict[str, Any]], int]:
    """One cleaned event per UID, and how many parsed objects had no usable UID."""
    groups: dict[str, list[Mapping[str, Any]]] = {}
    no_uid = 0
    for event in parsed:
        if not isinstance(event, Mapping):
            continue
        uid = event.get("uid")
        if not isinstance(uid, str) or not uid.strip() or len(uid) > 1000:
            no_uid += 1
            continue
        groups.setdefault(uid, []).append(event)
    out: dict[str, dict[str, Any]] = {}
    for uid, items in groups.items():
        masters = [e for e in items if not e.get("recurrenceId")]
        loose = sorted((e for e in items if e.get("recurrenceId")), key=lambda e: str(e.get("recurrenceId")))
        if masters:
            event = clean_event(masters[0])
        else:
            # Instances without their event: the first becomes the event, starting at its recurrence id.
            first = loose[0]
            event = clean_event(first)
            event.pop("recurrenceId", None)
            event["start"] = str(first["recurrenceId"])
            zone = first.get("recurrenceIdTimeZone") or first.get("timeZone")
            if isinstance(zone, str) and zone:
                event["timeZone"] = zone
            else:
                event.pop("timeZone", None)
        if loose:
            overrides = dict(event.get("recurrenceOverrides") or {})
            for item in loose:
                instance = clean_event(item)
                instance.pop("recurrenceId", None)
                overrides[str(item["recurrenceId"])] = instance_patch(event, instance)
            event["recurrenceOverrides"] = overrides
        out[uid] = event
    return out, no_uid


def digest(event: Mapping[str, Any]) -> str:
    material = {key: value for key, value in event.items() if key not in _UNSTABLE}
    raw = json.dumps(material, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


# ------------------------------------------------------------- writing them


@dataclass
class Outcome:
    complete: bool = True
    created: int = 0
    destroyed: int = 0
    kept: int = 0
    skipped: int = 0


def _set(jm: PersonJmap, session: Session, account: str, arguments: dict[str, Any]) -> dict[str, Any]:
    call = {"accountId": account, "sendSchedulingMessages": False, **arguments}
    return jm.request(session, [("CalendarEvent/set", call, "s")]).get("CalendarEvent/set") or {}


def _uid_clash(problem: Mapping[str, Any]) -> bool:
    return "uid" in (problem.get("properties") or []) and "exist" in str(problem.get("description") or "").lower()


def _still_wanted(subscription_id: str) -> bool:
    with db.session() as conn:
        row = conn.execute("SELECT state FROM calendar_subscriptions WHERE id = ?", (subscription_id,)).fetchone()
    return row is not None and row["state"] != "deleting"


def _forget_events(subscription_id: str, event_ids: list[str]) -> None:
    if not event_ids:
        return
    with db.session() as conn, db.write(conn):
        conn.executemany(
            "DELETE FROM calendar_feed_events WHERE subscription_id = ? AND event_id = ?",
            [(subscription_id, event_id) for event_id in event_ids],
        )


def _remember(subscription_id: str, rows: list[tuple[str, str, str]]) -> None:
    if not rows:
        return
    with db.session() as conn, db.write(conn):
        conn.executemany(
            "INSERT INTO calendar_feed_events (subscription_id, uid, event_id, digest) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(subscription_id, uid) DO UPDATE SET event_id = excluded.event_id, digest = excluded.digest",
            [(subscription_id, *row) for row in rows],
        )


def _destroy(jm: PersonJmap, session: Session, account: str, event_ids: list[str]) -> list[str]:
    """Destroy *event_ids*; returns those now gone (destroyed, or already missing)."""
    gone: list[str] = []
    for chunk in _chunks(event_ids, min(SET_CHUNK, session.max_set)):
        result = _set(jm, session, account, {"destroy": chunk})
        gone.extend(str(i) for i in result.get("destroyed") or [])
        for event_id, problem in (result.get("notDestroyed") or {}).items():
            if (problem or {}).get("type") == "notFound":
                gone.append(str(event_id))
            else:
                logger.warning("calendar feed: an event could not be removed (%s)", (problem or {}).get("type"))
    return gone


def _holders(jm: PersonJmap, session: Session, account: str, calendar_id: str, uids: list[str]) -> dict[str, list[str]]:
    """For each UID, the events in *calendar_id* that already hold it."""
    found: dict[str, list[str]] = {}
    per = max(1, min(session.max_calls, 16))
    for group in _chunks(uids, per):
        calls = [("CalendarEvent/query", {"accountId": account, "filter": {"uid": uid}}, f"q{n}") for n, uid in enumerate(group)]
        replies = jm.request_by_id(session, calls)
        for n, uid in enumerate(group):
            found[uid] = [str(i) for i in (replies.get(f"q{n}") or {}).get("ids") or []]
    where: dict[str, Mapping[str, Any]] = {}
    for chunk in _chunks([i for ids in found.values() for i in ids], session.max_get):
        got = jm.request(
            session, [("CalendarEvent/get", {"accountId": account, "ids": chunk, "properties": ["id", "uid", "calendarIds"]}, "g")]
        )
        for item in (got.get("CalendarEvent/get") or {}).get("list") or []:
            if isinstance(item, Mapping):
                where[str(item.get("id"))] = item.get("calendarIds") or {}
    return {uid: [i for i in ids if (where.get(i) or {}).get(calendar_id)] for uid, ids in found.items()}


def _create(
    jm: PersonJmap,
    session: Session,
    account: str,
    calendar_id: str,
    subscription_id: str,
    uids: list[str],
    wanted: Mapping[str, Mapping[str, Any]],
    digests: Mapping[str, str],
    outcome: Outcome,
    *,
    retry: bool,
) -> list[str]:
    """Create one chunk; returns UIDs whose create clashed with an event Aird may have left behind."""
    creates = {f"u{n}": {**wanted[uid], "calendarIds": {calendar_id: True}, "useDefaultAlerts": False} for n, uid in enumerate(uids)}
    result = _set(jm, session, account, {"create": creates})
    rows: list[tuple[str, str, str]] = []
    clashes: list[str] = []
    for cid, uid in zip(creates, uids, strict=True):
        made = (result.get("created") or {}).get(cid) or {}
        if made.get("id"):
            rows.append((uid, str(made["id"]), digests[uid]))
            outcome.created += 1
            continue
        problem = (result.get("notCreated") or {}).get(cid) or {}
        if retry and _uid_clash(problem):
            clashes.append(uid)
        else:
            if not _uid_clash(problem):
                logger.info("calendar feed: an event was refused (%s)", problem.get("type"))
            rows.append((uid, "", digests[uid]))  # remembered, so it is not retried until it changes
            outcome.skipped += 1
    _remember(subscription_id, rows)
    return clashes


def apply_events(
    jm: PersonJmap,
    session: Session,
    subscription: Mapping[str, Any],
    wanted: Mapping[str, Mapping[str, Any]],
    *,
    deadline: float,
) -> Outcome:
    """Make the feed's calendar hold *wanted* (UID → event), writing only what changed."""
    subscription_id = str(subscription["id"])
    account, calendar_id = str(subscription["account_id"]), str(subscription["calendar_id"])
    with db.session() as conn:
        known = {
            str(r["uid"]): (str(r["event_id"]), str(r["digest"]))
            for r in conn.execute("SELECT uid, event_id, digest FROM calendar_feed_events WHERE subscription_id = ?", (subscription_id,))
        }
    digests = {uid: digest(event) for uid, event in wanted.items()}
    outcome = Outcome()
    stale_skips = [uid for uid, (event_id, old) in known.items() if not event_id and digests.get(uid) != old]
    destroy = [event_id for uid, (event_id, old) in known.items() if event_id and digests.get(uid) != old]
    create = [uid for uid in wanted if uid not in known or known[uid][1] != digests[uid]]
    outcome.kept = sum(1 for uid, (event_id, old) in known.items() if event_id and digests.get(uid) == old)
    outcome.skipped = sum(1 for uid, (event_id, old) in known.items() if not event_id and digests.get(uid) == old)
    if stale_skips:
        with db.session() as conn, db.write(conn):
            conn.executemany(
                "DELETE FROM calendar_feed_events WHERE subscription_id = ? AND uid = ?", [(subscription_id, u) for u in stale_skips]
            )

    def stop() -> bool:
        if time.monotonic() > deadline or not _still_wanted(subscription_id):
            outcome.complete = False
            return True
        return False

    size = min(SET_CHUNK, session.max_set)
    for chunk in _chunks(destroy, size):
        if stop():
            return outcome
        gone = _destroy(jm, session, account, chunk)
        _forget_events(subscription_id, gone)
        outcome.destroyed += len(gone)
    clashes: list[str] = []
    for chunk in _chunks(create, size):
        if stop():
            return outcome
        clashes += _create(jm, session, account, calendar_id, subscription_id, chunk, wanted, digests, outcome, retry=True)
    if clashes:
        if stop():
            return outcome
        # Events in the feed's calendar with these UIDs are Aird's from a run that stopped before
        # recording them (or the person's own copy of the same feed): replace them. Elsewhere: skip.
        holders = _holders(jm, session, account, calendar_id, clashes)
        _destroy(jm, session, account, [i for ids in holders.values() for i in ids])
        for chunk in _chunks(clashes, size):
            _create(jm, session, account, calendar_id, subscription_id, chunk, wanted, digests, outcome, retry=False)
    return outcome


def parse_feed(jm: PersonJmap, session: Session, account: str, body: bytes) -> list[Any]:
    """Stalwart's reading of an ICS file, uploaded as the person."""
    sent = jm.upload(session, body, "text/calendar", account_id=account)
    got = jm.request(
        session,
        [("CalendarEvent/parse", {"accountId": account, "blobIds": [sent["blobId"]]}, "p")],
        using=[CALENDARS, PARSE, BLOB],
    )
    parsed = ((got.get("CalendarEvent/parse") or {}).get("parsed") or {}).get(sent["blobId"])
    if not isinstance(parsed, list):
        raise FeedError("not_icalendar")
    return parsed


def _lock(subscription_id: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(subscription_id, threading.Lock())


def import_feed(subscription: Mapping[str, Any], body: bytes) -> Outcome | None:
    """Parse *body* and bring the feed's calendar in line (blocking). None: another run holds this feed."""
    deadline = time.monotonic() + RUN_BUDGET_S
    lock = _lock(str(subscription["id"]))
    if not lock.acquire(blocking=False):
        return None
    try:
        jm = person_jmap()
        try:
            session = jm.session(str(subscription["owner"]))
            account = str(subscription["account_id"])
            got = jm.request(session, [("Calendar/get", {"accountId": account, "ids": [subscription["calendar_id"]]}, "c")])
            if not (got.get("Calendar/get") or {}).get("list"):
                raise FeedError("calendar_missing")
            wanted, _no_uid = events_by_uid(parse_feed(jm, session, account, body))
            if len(wanted) > MAX_FEED_EVENTS:
                raise FeedError("too_many_events")
            return apply_events(jm, session, subscription, wanted, deadline=deadline)
        except JmapError as exc:
            raise FeedError(_jmap_code(exc)) from None
    finally:
        lock.release()


def _jmap_code(exc: JmapError) -> str:
    if exc.reason == "no_mailbox":
        return "no_mailbox"
    if exc.reason == "too_large":
        return "too_large"
    if exc.reason == "rejected":
        return "calendar_rejected"
    return "calendar_unavailable"


# -------------------------------------------------------------- refreshing


def load(subscription_id: str, owner: str | None = None) -> sqlite3.Row | None:
    with db.session() as conn:
        if owner is None:
            return conn.execute("SELECT * FROM calendar_subscriptions WHERE id = ?", (subscription_id,)).fetchone()
        return conn.execute(
            "SELECT * FROM calendar_subscriptions WHERE id = ? AND owner = ?", (subscription_id, owner)
        ).fetchone()


def _update(subscription_id: str, **values: Any) -> None:
    values["updated_at"] = iso(now())
    columns = ", ".join(f"{name} = ?" for name in values)
    with db.session() as conn:
        conn.execute(f"UPDATE calendar_subscriptions SET {columns} WHERE id = ?", (*values.values(), subscription_id))


def _counts(subscription_id: str) -> tuple[int, int]:
    with db.session() as conn:
        row = conn.execute(
            "SELECT SUM(event_id != '') AS kept, SUM(event_id = '') AS skipped FROM calendar_feed_events WHERE subscription_id = ?",
            (subscription_id,),
        ).fetchone()
    return int(row["kept"] or 0), int(row["skipped"] or 0)


def _record_error(subscription_id: str, code: str) -> int:
    with db.session() as conn:
        conn.execute(
            "UPDATE calendar_subscriptions SET state = 'error', last_error = ?, failures = failures + 1, updated_at = ? "
            "WHERE id = ? AND state != 'deleting'",
            (code[:200], iso(now()), subscription_id),
        )
        row = conn.execute("SELECT failures FROM calendar_subscriptions WHERE id = ?", (subscription_id,)).fetchone()
    return int(row["failures"]) if row else 1


def _record_done(subscription_id: str, started: datetime, fetched: Fetched | None, *, imported: bool) -> None:
    values: dict[str, Any] = {"state": "ok", "last_fetched": iso(started), "last_error": None, "failures": 0}
    if fetched is not None:
        values.update(etag=fetched.etag, last_modified=fetched.last_modified)
        if imported:
            values["content_hash"] = fetched.content_hash
    if imported:
        values["event_count"], values["skipped_count"] = _counts(subscription_id)
    row = load(subscription_id)
    if row is not None and row["state"] != "deleting":
        _update(subscription_id, **values)


def _next_due(subscription_id: str, started: datetime) -> datetime | None:
    row = load(subscription_id)
    if row is None or row["state"] == "deleting":
        return None
    return started + timedelta(minutes=int(row["refresh_minutes"]))


def _plugin_allowed(owner: str) -> bool:
    """The same check the API makes (NextJsonHandler.plugin): the calendar plugin is assigned to *owner*."""
    from aird.plugins.access import user_may_use_plugin

    with db.session() as conn:
        return bool(user_may_use_plugin(PLUGIN, owner, conn))


async def refresh(subscription_id: str, owner: str) -> datetime | None:
    """One refresh of one feed. Returns when the next should run; None once the feed is gone."""
    subscription = await in_thread(load, subscription_id, owner)
    if subscription is None or subscription["state"] == "deleting":
        return None
    started = now()
    regular = started + timedelta(minutes=int(subscription["refresh_minutes"]))
    if not await in_thread(_plugin_allowed, owner):
        return regular
    settled = subscription["state"] == "ok" and bool(subscription["content_hash"])
    try:
        fetched = await fetch_feed(
            subscription["url"],
            etag=subscription["etag"] if settled else None,
            last_modified=subscription["last_modified"] if settled else None,
        )
        if fetched is None or (settled and fetched.content_hash == subscription["content_hash"]):
            await in_thread(_record_done, subscription_id, started, fetched, imported=False)
            return await in_thread(_next_due, subscription_id, started)
        outcome = await in_thread(import_feed, subscription, fetched.body)
    except FeedError as exc:
        logger.info("calendar feed %s (%s): %s", subscription_id, host_of(subscription["url"]), exc.code)
        failures = await in_thread(_record_error, subscription_id, exc.code)
        backoff = ERROR_RETRY * (2 ** min(max(failures - 1, 0), 6))
        return started + min(timedelta(minutes=int(subscription["refresh_minutes"])), backoff)
    if outcome is None:
        return started + timedelta(seconds=60)
    if not outcome.complete:
        kept, skipped = await in_thread(_counts, subscription_id)
        await in_thread(_update, subscription_id, event_count=kept, skipped_count=skipped)
        return started + timedelta(seconds=5)
    await in_thread(_record_done, subscription_id, started, fetched, imported=True)
    return await in_thread(_next_due, subscription_id, started)


async def refresh_timer(timer: Mapping[str, Any]) -> None:
    """Timer handler for ``calendar.feed_refresh``: refresh, then defer this timer to the next refresh."""
    from aird.next.core.timers import TimerDefer

    payload = timer.get("payload") if isinstance(timer.get("payload"), Mapping) else {}
    subscription_id, owner = payload.get("subscriptionId"), timer.get("owner")
    if not isinstance(subscription_id, str) or not isinstance(owner, str) or not owner:
        return
    if not flags.enabled(FLAG):
        raise TimerDefer(now() + timedelta(hours=1), "calendar feeds are off")
    try:
        due = await refresh(subscription_id, owner)
    except Exception:  # noqa: BLE001 - keep the feed alive; the next run tries again
        logger.exception("calendar feed %s: refresh failed", subscription_id)
        try:
            await in_thread(_record_error, subscription_id, "internal")
        except Exception:  # noqa: BLE001
            logger.exception("calendar feed %s: could not record the failure", subscription_id)
        due = now() + ERROR_RETRY
    if due is not None:
        raise TimerDefer(due, "next refresh")


# ------------------------------------------------------------------- the API


def item(row: Mapping[str, Any]) -> dict[str, Any]:
    """A subscription as the API shows it (wire ``CalendarSubscription``)."""
    state = row["state"] if row["state"] in ("pending", "ok", "error") else "pending"
    return {
        "id": row["id"],
        "url": row["url"],
        "name": row["name"],
        "account": row["account_id"],
        "calendarId": row["calendar_id"],
        "refreshMinutes": int(row["refresh_minutes"]),
        "color": row["color"],
        "state": state,
        "lastFetched": row["last_fetched"],
        "lastError": row["last_error"],
        "eventCount": int(row["event_count"]),
        "skippedCount": int(row["skipped_count"]),
        "createdCalendar": bool(row["created_calendar"]),
    }


def _url(value: Any) -> str:
    try:
        return normalize_url(value)
    except FeedError as exc:
        raise ApiError(400, "bad_request", exc.code) from None


def _name(value: Any, *, required: bool) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ApiError(400, "bad_request", "name_required")
    text = " ".join(value.split())
    if len(text) > NAME_MAX:
        raise ApiError(400, "bad_request", "name_too_long")
    return text


def _color(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not _COLOR_RE.match(value):
        raise ApiError(400, "bad_request", "bad_color")
    return value.lower()


def _minutes(value: Any) -> int:
    low, high = REFRESH_MINUTES
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise ApiError(400, "bad_request", "bad_refresh_minutes")
    return value


def _limit(bucket: str, limit: tuple[int, int]) -> None:
    with db.session() as conn:
        wait = db.consume(conn, bucket, limit=limit[0], window_s=limit[1], now=time.time())
    if wait is not None:
        raise ApiError(429, "rate_limited", retry_after=round(wait))


def _unavailable(exc: JmapError) -> ApiError:
    if exc.reason == "no_mailbox":
        return ApiError(409, "conflict", "no_mailbox")
    if exc.reason == "too_large":
        return ApiError(413, "too_large", "feed_too_large")
    logger.warning("calendar feeds: the calendar is unavailable (%s)", exc.reason)
    return ApiError(503, "unavailable", "calendar_unavailable")


def _fetch_problem(exc: FeedError) -> ApiError:
    if exc.code in _URL_PROBLEMS or exc.code.startswith("http_4"):
        return ApiError(400, "bad_request", exc.code)
    if exc.code == "too_large":
        return ApiError(413, "too_large", "feed_too_large")
    return ApiError(502, "unavailable", exc.code)


def _schedule(conn: sqlite3.Connection, owner: str, subscription_id: str, due: datetime) -> bool:
    """(Re)schedule the feed's refresh timer. False when a refresh is running (it sets its own next time)."""
    from aird.next.core import timers

    try:
        timers.schedule(
            conn,
            kind=REFRESH_KIND,
            owner=owner,
            due_at=due,
            payload={"subscriptionId": subscription_id},
            key=f"feed:{subscription_id}",
        )
        return True
    except ValueError:
        return False
    except (RuntimeError, sqlite3.Error):
        logger.warning("calendar feed %s: could not schedule its refresh", subscription_id, exc_info=True)
        return False


def _cancel_timer(conn: sqlite3.Connection, owner: str, subscription_id: str) -> None:
    from aird.next.core import timers

    try:
        for timer in timers.timers_for(conn, owner, REFRESH_KIND):
            if timer.get("state") == "pending" and (timer.get("payload") or {}).get("subscriptionId") == subscription_id:
                timers.cancel(conn, timer["id"], owner=owner)
    except sqlite3.Error:
        logger.warning("calendar feed %s: could not cancel its timer", subscription_id, exc_info=True)


def _owned(owner: str, subscription_id: str) -> sqlite3.Row:
    row = load(subscription_id, owner) if _ID_RE.match(subscription_id or "") else None
    if row is None or row["state"] == "deleting":
        raise ApiError(404, "not_found")
    return row


def list_subscriptions(owner: str) -> list[dict[str, Any]]:
    with db.session() as conn:
        rows = conn.execute(
            "SELECT * FROM calendar_subscriptions WHERE owner = ? AND state != 'deleting' ORDER BY created_at, id", (owner,)
        ).fetchall()
    return [item(row) for row in rows]


def get_subscription(owner: str, subscription_id: str) -> dict[str, Any]:
    return item(_owned(owner, subscription_id))


def _calendar(jm: PersonJmap, session: Session, account: str, calendar_id: str) -> Mapping[str, Any] | None:
    got = jm.request(session, [("Calendar/get", {"accountId": account, "ids": [calendar_id]}, "c")])
    found = [c for c in (got.get("Calendar/get") or {}).get("list") or [] if isinstance(c, Mapping)]
    return found[0] if found else None


def _make_calendar(jm: PersonJmap, session: Session, account: str, name: str, color: str | None) -> str:
    body: dict[str, Any] = {"name": name, "includeInAvailability": "none"}
    if color:
        body["color"] = color
    got = jm.request(session, [("Calendar/set", {"accountId": account, "create": {"feed": body}}, "c")])
    result = got.get("Calendar/set") or {}
    made = (result.get("created") or {}).get("feed") or {}
    if not made.get("id"):
        problem = (result.get("notCreated") or {}).get("feed") or {}
        raise JmapError("rejected", str(problem.get("description") or problem.get("type") or "calendar not created"))
    return str(made["id"])


def _drop_calendar(jm: PersonJmap, session: Session, account: str, calendar_id: str) -> None:
    got = jm.request(
        session, [("Calendar/set", {"accountId": account, "destroy": [calendar_id], "onDestroyRemoveEvents": True}, "c")]
    )
    problem = ((got.get("Calendar/set") or {}).get("notDestroyed") or {}).get(calendar_id)
    if problem and problem.get("type") != "notFound":
        raise JmapError("rejected", str(problem.get("description") or problem.get("type")))


def create_subscription(owner: str, body: Mapping[str, Any]) -> dict[str, Any]:
    """POST /api/calendar/subscriptions: make (or pick) the calendar, store the feed, schedule its first fill."""
    url = _url(body.get("url"))
    calendar_id = body.get("calendarId")
    if calendar_id is not None and (not isinstance(calendar_id, str) or not _ID_RE.match(calendar_id)):
        raise ApiError(400, "bad_request", "bad_calendar")
    name = _name(body.get("name"), required=calendar_id is None)
    color = _color(body.get("color"))
    minutes = _minutes(body["refreshMinutes"]) if body.get("refreshMinutes") is not None else DEFAULT_REFRESH_MINUTES
    _limit(f"feeds.create:{owner}", CREATE_LIMIT)
    with db.session() as conn:
        count = conn.execute("SELECT COUNT(*) FROM calendar_subscriptions WHERE owner = ?", (owner,)).fetchone()[0]
        if count >= MAX_SUBSCRIPTIONS:
            raise ApiError(409, "conflict", "too_many_subscriptions")
        if conn.execute("SELECT 1 FROM calendar_subscriptions WHERE owner = ? AND url = ?", (owner, url)).fetchone():
            raise ApiError(409, "conflict", "already_subscribed")
    jm = person_jmap()
    try:
        session = jm.session(owner)
        account = session.account_id
        if calendar_id:
            calendar = _calendar(jm, session, account, calendar_id)
            if calendar is None:
                raise ApiError(400, "bad_request", "unknown_calendar")
            rights = calendar.get("myRights") or {}
            if rights and not (rights.get("mayWriteAll") or rights.get("mayWriteOwn")):
                raise ApiError(403, "forbidden", "calendar_read_only")
            name = name or " ".join(str(calendar.get("name") or "Calendar").split())[:NAME_MAX]
            if color is None and isinstance(calendar.get("color"), str) and _COLOR_RE.match(calendar["color"]):
                color = calendar["color"].lower()
            created = False
        else:
            assert name is not None
            calendar_id = _make_calendar(jm, session, account, name, color)
            created = True
    except JmapError as exc:
        raise _unavailable(exc) from None
    subscription_id = "cs_" + secrets.token_urlsafe(12)
    stamp = now()
    try:
        with db.session() as conn:
            conn.execute(
                "INSERT INTO calendar_subscriptions (id, owner, url, name, color, account_id, calendar_id, created_calendar, "
                "refresh_minutes, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
                (subscription_id, owner, url, name, color, account, calendar_id, int(created), minutes, iso(stamp), iso(stamp)),
            )
            _schedule(conn, owner, subscription_id, stamp)
    except sqlite3.Error:
        if created:
            try:
                _drop_calendar(jm, session, account, calendar_id)
            except JmapError:
                logger.warning("calendar feeds: could not remove a calendar after a failed subscription")
        raise
    logger.info("calendar feed %s added (%s)", subscription_id, host_of(url))
    return get_subscription(owner, subscription_id)


def update_subscription(owner: str, subscription_id: str, body: Mapping[str, Any]) -> dict[str, Any]:
    """PATCH: name, color (also renaming or recolouring a calendar Aird made) and refresh interval."""
    row = _owned(owner, subscription_id)
    changes: dict[str, Any] = {}
    if "name" in body:
        changes["name"] = _name(body.get("name"), required=True)
    if "color" in body:
        changes["color"] = _color(body.get("color"))
    if "refreshMinutes" in body:
        changes["refresh_minutes"] = _minutes(body.get("refreshMinutes"))
    changes = {key: value for key, value in changes.items() if value != row[key]}
    if not changes:
        return item(row)
    patch = {key: changes[key] for key in ("name", "color") if key in changes}
    if patch and row["created_calendar"]:
        jm = person_jmap()
        try:
            session = jm.session(owner)
            got = jm.request(
                session, [("Calendar/set", {"accountId": row["account_id"], "update": {row["calendar_id"]: patch}}, "c")]
            )
            problem = ((got.get("Calendar/set") or {}).get("notUpdated") or {}).get(row["calendar_id"])
            if problem and problem.get("type") != "notFound":
                raise JmapError("rejected", str(problem.get("description") or problem.get("type")))
        except JmapError as exc:
            raise _unavailable(exc) from None
    _update(subscription_id, **changes)
    if "refresh_minutes" in changes:
        last = parse_iso(row["last_fetched"])
        due = max(now(), last + timedelta(minutes=changes["refresh_minutes"])) if last else now()
        with db.session() as conn:
            _schedule(conn, owner, subscription_id, due)
    return get_subscription(owner, subscription_id)


def delete_subscription(owner: str, subscription_id: str, *, keep_events: bool) -> None:
    """DELETE: forget the feed; without *keep_events* also remove its events (and a calendar Aird made)."""
    row = _owned(owner, subscription_id)
    _update(subscription_id, state="deleting")
    try:
        if not keep_events:
            jm = person_jmap()
            session = jm.session(owner)
            if row["created_calendar"]:
                _drop_calendar(jm, session, row["account_id"], row["calendar_id"])
            else:
                with db.session() as conn:
                    ids = [
                        str(r["event_id"])
                        for r in conn.execute(
                            "SELECT event_id FROM calendar_feed_events WHERE subscription_id = ? AND event_id != ''",
                            (subscription_id,),
                        )
                    ]
                _destroy(jm, session, row["account_id"], ids)
    except JmapError as exc:
        _update(subscription_id, state=row["state"])
        raise _unavailable(exc) from None
    with db.session() as conn:
        with db.write(conn):
            conn.execute("DELETE FROM calendar_feed_events WHERE subscription_id = ?", (subscription_id,))
            conn.execute("DELETE FROM calendar_subscriptions WHERE id = ? AND owner = ?", (subscription_id, owner))
        _cancel_timer(conn, owner, subscription_id)
    logger.info("calendar feed %s removed (events %s)", subscription_id, "kept" if keep_events else "removed")


def request_refresh(owner: str, subscription_id: str) -> dict[str, Any]:
    """POST …/refresh: refresh now (at most once a minute per feed)."""
    row = _owned(owner, subscription_id)
    moment = now()
    last = parse_iso(row["refresh_requested_at"])
    if last is not None and (moment - last).total_seconds() < REFRESH_NOW_EVERY_S:
        raise ApiError(429, "rate_limited", retry_after=max(1, round(REFRESH_NOW_EVERY_S - (moment - last).total_seconds())))
    _update(subscription_id, refresh_requested_at=iso(moment))
    with db.session() as conn:
        _schedule(conn, owner, subscription_id, moment)
    return item(row)


def _upload_for(owner: str, account: str | None, body: bytes) -> dict[str, Any]:
    jm = person_jmap()
    try:
        session = jm.session(owner)
        target = account or session.account_id
        if session.accounts and target not in session.accounts:
            raise ApiError(400, "bad_request", "unknown_account")
        sent = jm.upload(session, body, "text/calendar", account_id=target)
    except JmapError as exc:
        raise _unavailable(exc) from None
    return {"blobId": sent["blobId"], "type": "text/calendar", "size": int(sent["size"])}


async def import_url(owner: str, body: Mapping[str, Any]) -> dict[str, Any]:
    """POST /api/calendar/import-url: fetch an ICS file and upload it as the person; the client parses and imports it."""
    url = _url(body.get("url"))
    account = body.get("account")
    if account is not None and (not isinstance(account, str) or not _ID_RE.match(account)):
        raise ApiError(400, "bad_request", "bad_account")
    await in_thread(_limit, f"feeds.import:{owner}", IMPORT_LIMIT)
    try:
        fetched = await fetch_feed(url)
    except FeedError as exc:
        raise _fetch_problem(exc) from None
    assert fetched is not None
    return await in_thread(_upload_for, owner, account, fetched.body)
