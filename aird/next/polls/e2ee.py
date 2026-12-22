"""End-to-end polls: the space kind ``poll`` and what the server stops doing for them.

docs/e2ee-plan.md §5 and docs/build-notes/e2ee-built-E.md; only with the ``e2ee`` flag.
A poll's space is ``poll:<pollId>``; its members are everyone who may open it
(organizer, people, chats, groups, tags); public polls are never end-to-end.
In an end-to-end poll the device seals (docs/e2ee-format.md §6.1):

========================  ==========================
the question              ``question``
each option's label       ``option:<optionId>`` (option ids are made by the page)
========================  ==========================

Votes, counts, who is on it and the closing time stay plain. The claims,
sealed pushes, mentions from the device's lists and the old Android marker
are shared with lists (:mod:`aird.next.lists.e2ee`).
"""

from __future__ import annotations

import logging
from typing import Any

from aird.next.lists import e2ee as shared

logger = logging.getLogger(__name__)

KIND = "poll"
FLAG = shared.FLAG
FALLBACK_TITLE = shared.FALLBACK_TITLE
#: What a notification about an end-to-end poll says instead of its question.
POLL_WORDS = "A poll"

on = shared.on
sealed_ok = shared.sealed_ok
Refused = shared.Refused


def space(poll_id: str) -> str:
    return f"{KIND}:{poll_id}"


def e2e_ids(conn: Any, poll_ids: Any) -> set[str]:
    return shared.e2e_ids(conn, poll_ids, KIND)


def is_e2e(conn: Any, poll_id: str) -> bool:
    return shared.is_e2e(conn, poll_id, KIND)


def changed(conn: Any, poll_id: str) -> None:
    shared.changed(conn, poll_id, KIND)


def forget(conn: Any, poll_id: str) -> None:
    shared.forget(conn, poll_id, KIND)


def require(conn: Any, poll_id: str, values: dict[str, Any]) -> None:
    shared.require(conn, poll_id, values, KIND)


def members(conn: Any, poll_id: str) -> set[str]:
    """Everyone who may open the poll now (who may hold the key of ``poll:<id>``)."""
    with shared._rowed(conn) as raw:
        row = raw.execute("SELECT organizer FROM polls WHERE id = ?", (poll_id,)).fetchone()
        if row is None:
            owner = shared.claimed_by(raw, KIND, poll_id)
            return {owner} if owner else set()
        try:
            from aird.plugins.collab.live import audience_names

            names = set(audience_names(raw, KIND, poll_id))
        except Exception:  # noqa: BLE001
            logger.debug("e2ee: poll audience failed for %s", poll_id, exc_info=True)
            names = set()
        names.add(str(row["organizer"] or "").strip())
        names.discard("")
        return names


def public(conn: Any, poll_id: str) -> bool:
    raw = getattr(conn, "conn", conn)
    row = raw.execute("SELECT visibility FROM polls WHERE id = ?", (poll_id,)).fetchone()
    return row is not None and str(row[0] or "").strip().lower() != "private"


#: The sealed field of a poll's question (references open poll titles there).
QUESTION_FIELD = "question"


def option_field(option_id: str) -> str:
    return f"option:{option_id}"


def _title_where(_conn: Any, poll_id: str, _row: Any) -> tuple[str, str]:
    return space(poll_id), QUESTION_FIELD


def register() -> None:
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, members, public=public)
    except Exception:  # noqa: BLE001
        logger.warning("e2ee: could not register the poll space kind", exc_info=True)
    try:
        from aird.next.refs import sealed as ref_sealed

        # References show a sealed poll title: it opens as field "question", not "title".
        ref_sealed.register_title("poll", _title_where)
    except Exception:  # noqa: BLE001 - references without the hook show the fallback words
        logger.debug("e2ee: poll title hook not registered", exc_info=True)


def tell(conn: Any, poll_id: str, actor: str, preview: str, recipients: set[str]) -> None:
    """A poll notification without its question (sealed): "A poll" · "Shared with you" / "1 new vote"."""
    from aird.next.notifications import store as feed

    kind = "poll.votes" if preview == "Voted" else "poll.shared" if preview == "Shared with you" else ""
    if not kind:
        return
    for name in sorted(n for n in recipients if n and n.casefold() != actor.casefold()):
        feed.put(
            conn,
            name,
            kind=kind,
            group=f"poll:{poll_id}",
            title=POLL_WORDS,
            body="1 new vote" if kind == "poll.votes" else preview,
            url=f"/polls?id={poll_id}",
            actors=[actor] if actor else [],
            many="{n} new votes" if kind == "poll.votes" else "",
            push=True,
        )


register()
