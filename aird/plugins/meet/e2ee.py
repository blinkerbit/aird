"""Meetings end to end (docs/build-notes/e2ee-built-G.md, "Meetings").

A meeting is the space ``meet:<meetId>``. Its title is sealed on the device
as field ``title`` (``e2e1.<e>.<iv>.<ct>``) and stored as given; everything
else (times, people, the room, the link) stays readable, because calendars,
reminders and the call need it.

- **Who holds the key:** the organiser and everyone who may open the meeting
  (:func:`members`: its invitees, the people on the organiser's tags linked to
  it, chat members where it was shared and can open it). Email guests are not
  Aird people and never hold it.
- **Never end-to-end** (:func:`public`): meetings anyone in the organisation
  may open (``visibility = public``) and meetings a booking page made (the
  booker is outside Aird, and booking is public by design).
- **What goes out readable:** the calendar copy in Stalwart says
  :data:`CALENDAR_TITLE` with the times and the link, and so does the email
  invitation guests outside Aird get from it. The real title never leaves the
  devices.
- **Names:** a meeting with a sealed title gets a random short name
  (:func:`random_slug`), never one made from its title.
- **Notifications:** the device sends a sealed push (format §8) beside writes
  that notify; the feed gets it with general words (:data:`FALLBACK_TITLE`).

Everything here is inert while the ``e2ee`` flag is off.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
from concurrent.futures import Future
from typing import Any

from aird.next.refs import e2ee as shared

logger = logging.getLogger(__name__)

KIND = "meet"
TITLE_FIELD = "title"
#: The calendar event's title (and so the guests' email invitation) for an end-to-end meeting.
CALENDAR_TITLE = "Aird meeting"
#: The Notifications title shown until the device opens the sealed text.
FALLBACK_TITLE = "Aird meeting"
#: The meeting's chat is named this while its title is sealed (chat titles are chat's own space).
CHAT_TITLE = "Meeting"
_SLUG_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789"


def on() -> bool:
    return shared.on()


def space_of(meet_id: str) -> str:
    return f"{KIND}:{meet_id}"


def sealed(value: Any) -> bool:
    """Whether a title is a sealed field (any epoch)."""
    return shared.is_sealed(value)


# ---- the space kind ---------------------------------------------------------------


def _row(conn: sqlite3.Connection, meet_id: str) -> sqlite3.Row | None:
    cursor = conn.cursor()
    cursor.row_factory = sqlite3.Row
    return cursor.execute("SELECT * FROM meets WHERE id = ?", (meet_id,)).fetchone()


def members(conn: sqlite3.Connection, meet_id: str) -> set[str]:
    """Who may hold the key of ``meet:<id>``: the organiser and every Aird person who may open it."""
    row = _row(conn, meet_id)
    if row is None:
        return set()
    from aird.plugins.collab.live import audience_names

    # audience_names reads rows by column name; keep the caller's row_factory as it was.
    before = conn.row_factory
    conn.row_factory = sqlite3.Row
    try:
        names = set(audience_names(conn, KIND, meet_id))
    finally:
        conn.row_factory = before
    names.add(str(row["organizer"] or ""))
    return {name for name in names if name and "@" not in name}


def public(conn: sqlite3.Connection, meet_id: str) -> bool:
    """Open to anyone in the organisation, or made by a booking page: never end-to-end."""
    row = _row(conn, meet_id)
    if row is None:
        return False
    kind = str(row["kind"] or "") if "kind" in row.keys() else ""
    return str(row["visibility"] or "") != "private" or kind == "booking"


def register() -> None:
    """Teach the keys package the ``meet`` kind (at import; registering again replaces it)."""
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, members, public=public)
    except Exception:
        logger.warning("meet: could not register the meet space kind", exc_info=True)


def changed(conn: sqlite3.Connection, meet_id: str) -> None:
    """Membership may have changed (invitees, visibility, tags): grants, wraps, ready. Never raises."""
    if not on() or not meet_id:
        return
    try:
        from aird.next import keys

        keys.members_changed(conn, space_of(meet_id))
    except Exception:
        logger.debug("meet: members_changed failed for %s", meet_id, exc_info=True)


def forget(conn: sqlite3.Connection, meet_id: str) -> None:
    """The meeting was deleted: drop its keys."""
    if not on() or not meet_id:
        return
    try:
        from aird.next import keys

        keys.forget_space(conn, space_of(meet_id))
    except Exception:
        logger.warning("meet: forgetting the keys of %s failed", meet_id, exc_info=True)


def state(conn: sqlite3.Connection, meet_id: str):
    """``keys.space_state`` of the meeting, or None (flag off or a failure)."""
    if not on():
        return None
    try:
        from aird.next import keys

        return keys.space_state(conn, space_of(meet_id))
    except Exception:
        logger.debug("meet: space state failed for %s", meet_id, exc_info=True)
        return None


def ready(conn: sqlite3.Connection, meet_id: str) -> bool:
    """The space can become (or is) end-to-end: every member is on, and it isn't public."""
    found = state(conn, meet_id)
    return bool(found is not None and (found.ready or found.e2e))


def is_e2e(conn: sqlite3.Connection, meet_id: str) -> bool:
    found = state(conn, meet_id)
    return bool(found is not None and found.e2e)


def require_title(conn: sqlite3.Connection, meet_id: str, title: Any) -> None:
    """Raise ``keys.PlainRejected`` for a plain title in an end-to-end meeting."""
    if not on():
        return
    from aird.next import keys

    keys.require_sealed(conn, space_of(meet_id), {TITLE_FIELD: title})


# ---- names and words ----------------------------------------------------------------


def random_slug(conn: sqlite3.Connection) -> str:
    """A short name with nothing of the title in it (``k7f3qzm2ab``), unique among meetings."""
    for _attempt in range(16):
        slug = "".join(secrets.choice(_SLUG_ALPHABET) for _ in range(10))
        if conn.execute("SELECT 1 FROM meets WHERE slug = ?", (slug,)).fetchone() is None:
            return slug
    raise ValueError("Could not assign a slug")


def chat_title(title: Any) -> str:
    return CHAT_TITLE if sealed(title) else str(title or "")


def audit_title(title: Any) -> Any:
    return "(end-to-end)" if sealed(title) else title


# ---- what the API answers ---------------------------------------------------------------


def row_fields(title: Any, draft: Any) -> dict[str, Any]:
    """Extra fields for a meeting's JSON: ``e2e`` (the title is sealed) and ``title_pending``."""
    if not on():
        return {}
    out: dict[str, Any] = {}
    if sealed(title):
        out["e2e"] = True
    if draft:
        out["title_pending"] = True
    return out


def for_app(meeting: dict[str, Any], user_agent: str | None) -> dict[str, Any]:
    """The old Android app gets ``"e2e": "required-app-update"`` for an end-to-end meeting."""
    if meeting.get("e2e") is True and shared.old_android(user_agent):
        meeting["e2e"] = shared.REQUIRED_APP_UPDATE
    return meeting


def push_for(meet_id: str, raw: Any) -> dict[str, Any] | None:
    """The sealed push the device sent, when it is one for this meeting's space."""
    checked = shared.checked_push(raw)
    if checked is None or checked.get("space") != space_of(meet_id):
        return None
    return checked


# ---- notifications -----------------------------------------------------------------------


def note_invites(meet: dict[str, Any], organizer: str, participants: list[str], *, push: dict[str, Any] | None) -> int:
    """Invitees of a meeting with a sealed title get it in Notifications, sealed, with general words."""
    from aird.next.notifications import store as feed

    meet_id = str(meet.get("id") or "")
    slug = str(meet.get("slug") or "")
    sent = 0
    for person in dict.fromkeys(participants or []):
        if not person or person == organizer or "@" in person:
            continue
        feed.put_new(
            person,
            kind="meet.invite",
            group=f"meet:{meet_id}:invite",
            title=FALLBACK_TITLE,
            body=f"{organizer} invited you to a meeting",
            url=f"/meet/{slug}" if slug else "/meet",
            actors=[organizer],
            push=True,
            sealed=push,
        )
        sent += 1
    return sent


def note_started(conn: sqlite3.Connection, meet_id: str, actor: str, push: dict[str, Any] | None) -> int:
    """Everyone who may open a meeting with a sealed title hears that its call started (never its title)."""
    from aird.next.notifications import store as feed
    from aird.plugins.collab.live import audience_names

    row = _row(conn, meet_id)
    if row is None:
        return 0
    slug = str(row["slug"] or "")
    sent = 0
    before = conn.row_factory
    conn.row_factory = sqlite3.Row
    try:
        audience = sorted(audience_names(conn, KIND, meet_id))
    finally:
        conn.row_factory = before
    for name in audience:
        if not name or name.casefold() == actor.casefold() or "@" in name:
            continue
        feed.put(
            conn,
            name,
            kind="meet.started",
            group=f"meet:{meet_id}",
            title=FALLBACK_TITLE,
            body=f"{actor} started a meeting",
            url=f"/meet/{slug}" if slug else "/meet",
            actors=[actor],
            push=True,
            sealed=push,
        )
        sent += 1
    return sent


# ---- the calendar copy ------------------------------------------------------------------


def retitle_calendar_later(organizer: str, uid: str) -> Future | None:
    """Rename the meeting's calendar event to :data:`CALENDAR_TITLE`, off the IO loop (best effort)."""
    if not organizer or not uid:
        return None
    from aird.plugins.meet import calendar_link

    def work() -> str:
        try:
            return calendar_link.retitle_event(organizer, uid, CALENDAR_TITLE)
        except Exception:
            logger.warning("meet: renaming the calendar event of an end-to-end meeting failed", exc_info=True)
            return "failed"

    try:
        return calendar_link.pool().submit(work)
    except RuntimeError:
        return None
