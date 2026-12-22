"""Comments on list lines (docs/planner-api.md §4), behind the ``planner`` flag.

``GET    /api/next/lists/<listId>/items/<itemId>/comments``
    ``{comments: [{id, author, body, createdAt, editedAt}]}``, oldest first: anyone who may open the list.
``POST   /api/next/lists/<listId>/items/<itemId>/comments`` ``{body, mentions?, push?, id?}``
    The new comment: owners, editors, commenters and the line's own people (not viewers).
``PATCH  /api/next/lists/<listId>/comments/<id>`` ``{body}``
    The author only.
``DELETE /api/next/lists/<listId>/comments/<id>``
    The author, or the list's owner.

Bodies are at most :data:`BODY_MAX` characters. On an end-to-end list ``body``
must be a sealed value for field ``comment:<id>`` (422 ``plain_rejected``
otherwise), and the id is one the writer claimed first
(``POST /api/next/lists/e2ee/claim {kind: "comment"}``) and sends as ``id``.
``mentions`` (usernames named in the comment) and ``push`` (the device's
sealed push) are as for lines in :mod:`aird.next.lists.e2ee`; on plain lists
``mentions`` are taken as sent too.

Readers of the list hear ``live_state {topic: "lists", accountId: <listId>,
changed: {comments: <itemId>}}`` (the contract's ``{kind: 'comments', itemId}``),
and the line's ``commentCount`` changes with its ``ListItem`` state.
The task's people, its creator and the people mentioned get ``list.comment``.
"""

from __future__ import annotations

import logging
import secrets
import sqlite3
from typing import Any

from aird.next.core.http import ApiError
from aird.next.lists import e2ee, records, tasks

logger = logging.getLogger(__name__)

BODY_MAX = 8000
#: The claim kind of comment ids on end-to-end lists.
CLAIM_KIND = "list-comment"
#: The most comments one GET returns (the newest are kept).
PAGE_MAX = 1000


def _check_on() -> None:
    if not tasks.on():
        raise ApiError(404, "disabled", "planner")


def record(row: Any) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "author": str(row["author"]),
        "body": str(row["body"] or ""),
        "createdAt": str(row["created_at"] or ""),
        "editedAt": str(row["edited_at"]) if row["edited_at"] else None,
    }


def _list(conn: sqlite3.Connection, list_id: str, username: str) -> sqlite3.Row:
    row = records.list_row(conn, list_id)
    if not records.may_view(conn, row, username):
        raise ApiError(404, "not_found", "list")
    assert row is not None
    return row


def _line(conn: sqlite3.Connection, list_id: str, item_id: str) -> sqlite3.Row:
    line = conn.execute("SELECT * FROM list_items WHERE id = ? AND list_id = ?", (item_id, list_id)).fetchone()
    if line is None:
        raise ApiError(404, "not_found", "item")
    return line


def _body(conn: sqlite3.Connection, list_id: str, raw: Any) -> str:
    """The body as stored: plain text (trimmed, at most :data:`BODY_MAX`), or a sealed value on an end-to-end list."""
    if not isinstance(raw, str):
        raise ApiError(400, "bad_request", "body")
    if e2ee.is_e2e(conn, list_id):
        if not e2ee.sealed_ok(raw):
            raise ApiError(413 if e2ee.is_sealed(raw) else 422, "too_large" if e2ee.is_sealed(raw) else "plain_rejected", "body")
        try:
            e2ee.require(conn, list_id, {"body": raw})
        except e2ee.Refused as refused:
            raise ApiError(413 if refused.code == "too_large" else 422, refused.code, "body") from None
        return raw
    text = raw.strip()
    if not text:
        raise ApiError(422, "empty", "body")
    if len(text) > BODY_MAX:
        raise ApiError(413, "too_large", "body")
    return text


def list_comments(conn: sqlite3.Connection, list_id: str, item_id: str, username: str) -> dict[str, Any]:
    _check_on()
    _list(conn, list_id, username)
    _line(conn, list_id, item_id)
    rows = conn.execute(
        "SELECT * FROM (SELECT * FROM list_item_comments WHERE item_id = ? AND list_id = ? ORDER BY created_at DESC, id DESC LIMIT ?) "
        "ORDER BY created_at, id",
        (item_id, list_id, PAGE_MAX),
    ).fetchall()
    return {"comments": [record(row) for row in rows]}


def add(conn: sqlite3.Connection, list_id: str, item_id: str, username: str, body: dict[str, Any]) -> dict[str, Any]:
    _check_on()
    row = _list(conn, list_id, username)
    line = _line(conn, list_id, item_id)
    from aird.plugins.collab import lists_db

    if not lists_db.may_act(conn, row, item_id, username):
        raise ApiError(403, "not_allowed", "comment")
    sealed = e2ee.is_e2e(conn, list_id)
    text = _body(conn, list_id, body.get("body"))
    if sealed:
        comment_id = str(body.get("id") or "")
        if not comment_id or e2ee.claimed_by(conn, CLAIM_KIND, comment_id) != username:
            # The id a sealed body was sealed for is one the writer claimed (docs/planner-api.md §4).
            raise ApiError(422, "claim", "id")
        if conn.execute("SELECT 1 FROM list_item_comments WHERE id = ?", (comment_id,)).fetchone():
            raise ApiError(409, "conflict", "id")
        e2ee.drop_claim(conn, CLAIM_KIND, comment_id)
    else:
        comment_id = "c_" + secrets.token_urlsafe(12)
    mentions = e2ee.clean_names(body.get("mentions")) if body.get("mentions") is not None else []
    if mentions is None:
        raise ApiError(400, "bad_request", "mentions")
    now = tasks.now_iso()
    conn.execute(
        "INSERT INTO list_item_comments (id, item_id, list_id, author, body, created_at, edited_at) VALUES (?,?,?,?,?,?,NULL)",
        (comment_id, item_id, list_id, username, text, now),
    )
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (now, list_id))
    conn.commit()
    made = conn.execute("SELECT * FROM list_item_comments WHERE id = ?", (comment_id,)).fetchone()
    _tell(conn, row, line, username, text, mentions, body.get("push"), sealed=sealed)
    return record(made)


def _tell(
    conn: sqlite3.Connection, row: sqlite3.Row, line: sqlite3.Row, author: str, text: str, mentions: list[str], push: Any, *, sealed: bool
) -> None:
    """``list.comment`` to the task's people and creator, and the people mentioned who may open the list."""
    item_id = str(line["id"])
    names = set(tasks.people_of(conn, item_id)) | set(tasks.creators(conn, [item_id]).values())
    for name in mentions:
        if records.may_view(conn, row, name):
            names.add(name)
    who = tasks.display_name(conn, author)
    try:
        tasks.tell(
            conn,
            item_id,
            names,
            kind="list.comment",
            title=f"{who} commented on a task",
            actor=author,
            group=f"list:{row['id']}:comments:{item_id}",
            push=push,
            body=None if sealed else tasks._short(text, 120),
            many="{n} new comments",
        )
    except Exception:  # noqa: BLE001 - the comment stands either way
        logger.warning("lists: comment alert failed", exc_info=True)


def _comment(conn: sqlite3.Connection, list_id: str, comment_id: str) -> sqlite3.Row:
    found = conn.execute("SELECT * FROM list_item_comments WHERE id = ? AND list_id = ?", (comment_id, list_id)).fetchone()
    if found is None:
        raise ApiError(404, "not_found", "comment")
    return found


def edit(conn: sqlite3.Connection, list_id: str, comment_id: str, username: str, body: dict[str, Any]) -> dict[str, Any]:
    _check_on()
    _list(conn, list_id, username)
    found = _comment(conn, list_id, comment_id)
    if str(found["author"]) != username:
        raise ApiError(403, "not_allowed", "author")
    text = _body(conn, list_id, body.get("body"))
    conn.execute("UPDATE list_item_comments SET body = ?, edited_at = ? WHERE id = ?", (text, tasks.now_iso(), comment_id))
    conn.commit()
    return record(_comment(conn, list_id, comment_id))


def remove(conn: sqlite3.Connection, list_id: str, comment_id: str, username: str) -> str:
    """Delete a comment; returns its line's id."""
    _check_on()
    row = _list(conn, list_id, username)
    found = _comment(conn, list_id, comment_id)
    if str(found["author"]) != username and str(row["organizer"]) != username:
        raise ApiError(403, "not_allowed", "author")
    conn.execute("DELETE FROM list_item_comments WHERE id = ?", (comment_id,))
    conn.execute("UPDATE collab_lists SET updated_at = ? WHERE id = ?", (tasks.now_iso(), list_id))
    conn.commit()
    return str(found["item_id"])


def announce(conn: sqlite3.Connection, username: str, list_id: str, item_id: str) -> None:
    """Readers of the list: ``{comments: <itemId>}`` on the list topic, the new item state, and My tasks."""
    from aird.next import live as next_live
    from aird.next.lists import TOPIC, live
    from aird.next.lists.store import Ctx

    try:
        ctx = Ctx(conn=conn, main=None, username=username)
        ctx.touched.add(list_id)
        ctx.tasks_touched[list_id] = {item_id}
        live.announce(ctx)
        for name in sorted(live.could_be_looking(conn, list_id)):
            next_live.publish_state(name, TOPIC, {"comments": item_id}, account_id=list_id)
    except Exception:  # noqa: BLE001
        logger.debug("lists: comment live update failed", exc_info=True)
