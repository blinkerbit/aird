"""End-to-end blinks (the ``e2ee`` flag; docs/build-notes/e2ee-built-G.md "Blinks").

Each blink is its own space ``blink:<id>``: the poster and the audience, fixed
when the blink is posted. Posting one end to end is two steps, because the
poster's device makes the space's key before it seals anything:

1. ``POST /api/next/blinks/prepare {audience?}`` works out the audience now,
   keeps it with a new blink id in ``next_blink_drafts`` and answers
   ``{id, space, ready, waiting}``. ``ready`` means everyone in the audience
   has turned encryption on, so the device can make epoch 1.
2. ``POST /api/next/blinks/text {id, text, bg, font}`` or ``/media`` with
   ``id`` posts it with that audience. When the space is end to end, the text
   and caption must be sealed fields (``body`` and ``caption``, format §6.1),
   and the photo, video and poster frame encrypted files (format §7.1) made
   with the space's file key at ``epoch``. The server stores them as given:
   no Pillow, no reading.

When the space isn't ready (someone hasn't turned encryption on), the device
posts the blink plain, as before, with or without the draft id. With the flag
off none of this exists: ``prepare`` answers 404 ``disabled`` and the space
kind is never asked about.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass
from typing import Any

from aird.next.refs.e2ee import REQUIRED_APP_UPDATE, is_sealed, old_android, on

logger = logging.getLogger(__name__)

KIND = "blink"
#: A prepared id is good for this long; the sweep forgets older ones.
DRAFT_MS = 3600 * 1000
#: Sealed values are longer than the text: 300 characters can be 1200 bytes of UTF-8, then base64.
SEALED_TEXT_MAX = 4096
SEALED_CAPTION_MAX = 2048
#: Field names inside ``blink:<id>`` (format §6.1).
BODY_FIELD = "body"
CAPTION_FIELD = "caption"


def space_of(blink_id: str) -> str:
    return f"{KIND}:{blink_id}"


@dataclass(frozen=True)
class Draft:
    id: str
    poster: str
    audience: dict[str, Any]
    reach: frozenset[str]


def _members(conn: Any, ref_id: str) -> set[str]:
    """Who holds ``blink:<id>``'s key: the poster and the audience as fixed at posting (or at prepare)."""
    rows = conn.execute("SELECT poster FROM next_blinks WHERE id = ?", (ref_id,)).fetchone()
    if rows is not None:
        audience = conn.execute("SELECT username FROM next_blink_audience WHERE blink_id = ?", (ref_id,)).fetchall()
        return {str(rows[0])} | {str(r[0]) for r in audience}
    draft = conn.execute("SELECT poster, reach_json FROM next_blink_drafts WHERE id = ?", (ref_id,)).fetchone()
    if draft is None:
        return set()
    try:
        reach = json.loads(draft[1] or "[]")
    except ValueError:
        reach = []
    return {str(draft[0])} | {str(name) for name in reach if isinstance(name, str)}


def register() -> None:
    """``keys.register_space_kind('blink', …)``. Blinks are never public."""
    try:
        from aird.next import keys

        keys.register_space_kind(KIND, _members, public=lambda _conn, _ref: False)
    except Exception:
        logger.warning("blinks: could not register the blink space kind", exc_info=True)


register()


# ── Drafts ─────────────────────────────────────────────────────────────────


def put_draft(conn: sqlite3.Connection, blink_id: str, poster: str, audience: dict[str, Any], reach: set[str], now: int) -> None:
    conn.execute(
        "INSERT INTO next_blink_drafts (id, poster, audience_json, reach_json, created_at) VALUES (?, ?, ?, ?, ?)",
        (blink_id, poster, json.dumps(audience, separators=(",", ":")), json.dumps(sorted(reach)), now),
    )


def draft(conn: sqlite3.Connection, blink_id: Any, poster: str, now: int) -> Draft | None:
    """The poster's live draft *blink_id*, or None."""
    if not isinstance(blink_id, str) or not blink_id:
        return None
    row = conn.execute(
        "SELECT id, poster, audience_json, reach_json FROM next_blink_drafts WHERE id = ? AND poster = ? AND created_at > ?",
        (blink_id, poster, now - DRAFT_MS),
    ).fetchone()
    if row is None:
        return None
    try:
        audience = json.loads(row[2] or "{}")
        reach = json.loads(row[3] or "[]")
    except ValueError:
        return None
    return Draft(id=str(row[0]), poster=str(row[1]), audience=audience if isinstance(audience, dict) else {},
                 reach=frozenset(str(n) for n in reach if isinstance(n, str)))


def drop_draft(conn: sqlite3.Connection, blink_id: str) -> None:
    conn.execute("DELETE FROM next_blink_drafts WHERE id = ?", (blink_id,))


def old_drafts(conn: sqlite3.Connection, now: int) -> list[str]:
    """Drafts past their hour (deleted here); their spaces are forgotten by the caller."""
    rows = conn.execute("SELECT id FROM next_blink_drafts WHERE created_at <= ?", (now - DRAFT_MS,)).fetchall()
    ids = [str(r[0]) for r in rows]
    if ids:
        conn.executemany("DELETE FROM next_blink_drafts WHERE id = ?", [(i,) for i in ids])
    return ids


# ── The space ──────────────────────────────────────────────────────────────


def space_info(conn: sqlite3.Connection, blink_id: str) -> dict[str, Any]:
    """``{space, state, epoch, ready, waiting}`` after telling the keys package who is in it."""
    from aird.next import keys

    space = space_of(blink_id)
    keys.members_changed(conn, space)
    state = keys.space_state(conn, space)
    return {"space": space, "state": state.state, "epoch": state.epoch, "ready": state.ready, "waiting": state.waiting}


def is_e2e(conn: sqlite3.Connection, blink_id: str) -> tuple[bool, int]:
    """Whether ``blink:<id>`` is end to end now, and its newest epoch."""
    if not on():
        return False, 0
    from aird.next import keys

    try:
        state = keys.space_state(conn, space_of(blink_id))
    except Exception:
        logger.debug("blinks: space state failed", exc_info=True)
        return False, 0
    return bool(state.e2e), int(state.epoch)


def require_sealed(conn: sqlite3.Connection, blink_id: str, values: dict[str, Any]) -> None:
    """422 ``plain_rejected`` (keys.PlainRejected) for plain text in an end-to-end blink."""
    from aird.next import keys

    keys.require_sealed(conn, space_of(blink_id), values)


def sealed_epoch(value: str) -> int:
    """The epoch a sealed field was made with (``e2e1.<e>.…``)."""
    try:
        return int(value.split(".")[1])
    except (IndexError, ValueError):
        return 0


def forget(conn: sqlite3.Connection, blink_id: str) -> None:
    """The blink went (deleted, expired, or a draft never posted): drop its space (flag on only)."""
    if not on():
        return
    try:
        from aird.next import keys

        keys.forget_space(conn, space_of(blink_id))
    except Exception:
        logger.warning("blinks: could not forget the space of %s", blink_id, exc_info=True)


# ── Answers ────────────────────────────────────────────────────────────────


def mark(out: dict[str, Any], row: sqlite3.Row) -> dict[str, Any]:
    """An end-to-end blink's JSON says where it opens: ``e2e: true``, ``space`` and ``epoch``."""
    try:
        epoch = int(row["e2e_epoch"] or 0)
    except (IndexError, KeyError):
        epoch = 0
    if epoch > 0:
        out.update(e2e=True, space=space_of(str(row["id"])), epoch=epoch)
    return out


def for_app(reply: Any, user_agent: str | None) -> Any:
    """For the Android app before end-to-end: ``"e2e": "required-app-update"`` on every sealed blink."""
    if not old_android(user_agent) or not isinstance(reply, dict):
        return reply

    def fix(blink: Any) -> None:
        if isinstance(blink, dict) and blink.get("e2e") is True:
            blink["e2e"] = REQUIRED_APP_UPDATE

    fix(reply.get("blink"))
    for blink in reply.get("blinks") or []:
        fix(blink)
    return reply


def tag_name(conn: sqlite3.Connection, tag_id: int, owner: str, name: str) -> dict[str, Any]:
    """An own tag for the composer: a sealed name says where it opens (``nameSpace``, ``nameField``)."""
    if not is_sealed(name):
        return {}
    try:
        from aird.next.tags import e2ee as tags_e2ee

        return {"nameSpace": tags_e2ee.space_of(conn, tag_id, owner), "nameField": tags_e2ee.name_field(tag_id)}
    except Exception:
        return {"nameSpace": f"self:{owner}", "nameField": f"tag:{tag_id}:name"}
