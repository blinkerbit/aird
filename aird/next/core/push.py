"""Web push for the new web app, and buttons on its notifications.

``live.notify(..., push=True)`` shows a notification in the person's open tabs
and queues a web push with the same id, in the PushPayloadV2 format
(aird/next/contracts/wire.schema.json). The service worker
(aird/static/js/sw.js) shows that payload as it is, so sections never edit it.

A button on a pushed notification is a :class:`Button`. Each one gets a random
token, stored only as a hash. The service worker POSTs the token to the
button's endpoint, a :class:`PushActionHandler` subclass, because it cannot
send an XSRF token. Using one button spends every button of that
notification, and unused tokens expire after a week.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
import sqlite3
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from aird.next.core.http import ApiError, NextJsonHandler

logger = logging.getLogger(__name__)

TOKEN_TTL_S = 7 * 86400
MAX_BUTTONS = 2
MAX_DATA_BYTES = 4096
BUTTON_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
ACTION_RE = re.compile(r"^[a-z]+(\.[a-z_]+)+$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS next_push_tokens (
    token_hash TEXT PRIMARY KEY,
    grp TEXT NOT NULL,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    data_json TEXT NOT NULL,
    expires_at REAL NOT NULL,
    used_at REAL
);
CREATE INDEX IF NOT EXISTS idx_next_push_tokens_grp ON next_push_tokens(grp);
CREATE INDEX IF NOT EXISTS idx_next_push_tokens_expiry ON next_push_tokens(expires_at);
"""


def ensure_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


@dataclass(frozen=True)
class Button:
    """A button on a pushed notification (PushAction on the wire)."""

    #: Short id, for example "archive".
    id: str
    #: Shown on the notification.
    title: str
    #: The PushActionHandler route that redeems the token; under /api/.
    endpoint: str
    #: Handed to PushActionHandler.act(), for example "mail.archive".
    action: str
    #: Handed to act() too; at most 4 KB as JSON.
    data: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Claim:
    """What a redeemed token asks for."""

    action: str
    data: dict[str, Any]


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _db(conn: sqlite3.Connection | None) -> sqlite3.Connection | None:
    if conn is not None:
        return conn
    import aird.constants as constants

    return getattr(constants, "DB_CONN", None)


def _check(button: Button) -> str:
    if not BUTTON_ID_RE.match(button.id):
        raise ValueError(f"bad button id {button.id!r}")
    if not ACTION_RE.match(button.action):
        raise ValueError(f"bad button action {button.action!r}")
    if not button.endpoint.startswith("/api/") or len(button.endpoint) > 512:
        raise ValueError("button endpoint must be an /api/ path on this site")
    data = json.dumps(dict(button.data), separators=(",", ":"), ensure_ascii=False)
    if len(data.encode("utf-8")) > MAX_DATA_BYTES:
        raise ValueError("button data is too large")
    return data


def issue(
    conn: sqlite3.Connection,
    username: str,
    group: str,
    buttons: Sequence[Button],
    *,
    ttl_s: float = TOKEN_TTL_S,
    now: float | None = None,
) -> list[dict[str, str]]:
    """Store a token for each button; returns them as PushAction objects."""
    if len(buttons) > MAX_BUTTONS:
        raise ValueError(f"at most {MAX_BUTTONS} buttons")
    moment = time.time() if now is None else now
    rows = []
    actions = []
    for button in buttons:
        data = _check(button)
        token = secrets.token_urlsafe(32)
        rows.append((_hash(token), group, username, button.action, data, moment + ttl_s))
        actions.append({"id": button.id, "title": button.title[:64], "endpoint": button.endpoint, "token": token})
    ensure_schema(conn)
    conn.execute("DELETE FROM next_push_tokens WHERE expires_at < ?", (moment - 86400,))
    conn.executemany(
        "INSERT INTO next_push_tokens(token_hash, grp, username, action, data_json, expires_at) VALUES(?,?,?,?,?,?)",
        rows,
    )
    conn.commit()
    return actions


def redeem(conn: sqlite3.Connection, token: str, username: str, *, now: float | None = None) -> Claim | None:
    """Spend *token* and its siblings. None when it is unknown, spent, expired or someone else's."""
    moment = time.time() if now is None else now
    row = conn.execute(
        "SELECT grp, username, action, data_json, expires_at, used_at FROM next_push_tokens WHERE token_hash = ?",
        (_hash(token),),
    ).fetchone()
    if row is None or row[1] != username or row[5] is not None or row[4] <= moment:
        return None
    spent = conn.execute(
        "UPDATE next_push_tokens SET used_at = ? WHERE grp = ? AND username = ? AND used_at IS NULL",
        (moment, row[0], username),
    )
    conn.commit()
    if spent.rowcount < 1:  # another worker redeemed this notification first
        return None
    return Claim(action=row[2], data=json.loads(row[3]))


def queue_push(
    username: str,
    *,
    notify_id: str,
    kind: str,
    title: str,
    url: str | None,
    body: str | None = None,
    tag: str | None = None,
    badge: int | None = None,
    buttons: Sequence[Button] = (),
    push_ttl: int = 86400,
    conn: sqlite3.Connection | None = None,
) -> bool:
    """Queue a PushPayloadV2 web push to every device *username* turned push on for."""
    payload: dict[str, Any] = {"v": 2, "notifyId": notify_id, "kind": kind, "title": title[:256], "url": url or "/"}
    if body:
        payload["body"] = body[:1024]
    if tag:
        payload["tag"] = tag[:128]
    if badge is not None:
        payload["badge"] = max(0, int(badge))
    if buttons:
        db = _db(conn)
        if db is None:
            logger.warning("push buttons dropped: no database")
        else:
            payload["actions"] = issue(db, username, notify_id, buttons)
    from aird.notifications.engine import enqueue_push

    return enqueue_push(username=username, kind=kind, notify_id=notify_id, payload=payload, push_ttl=push_ttl)


class PushActionHandler(NextJsonHandler):
    """Endpoint for notification buttons. Subclasses implement :meth:`act`.

    The service worker POSTs ``{"token": ...}`` with the session cookie; the
    reply is 204, or 410 when the token is spent or expired (the worker then
    opens the notification's page instead).
    """

    def check_xsrf_cookie(self) -> None:
        # The worker cannot send an XSRF token. The single-use token, bound to
        # this person and checked in post(), stands in for it.
        return None

    async def post(self, *args: str) -> None:
        token = self.json_body().get("token")
        if not isinstance(token, str) or not 16 <= len(token) <= 1024:
            raise ApiError(400, "bad_request", "token")
        claim = redeem(self.db_conn, token, self.username)
        if claim is None:
            raise ApiError(410, "gone", "token_spent")
        await self.act(claim.action, claim.data)
        self.set_status(204)
        self.finish()

    async def act(self, action: str, data: dict[str, Any]) -> None:
        raise NotImplementedError
