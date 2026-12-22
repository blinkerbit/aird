"""End-to-end calls, the server half (docs/build-notes/e2ee-built-H.md, docs/e2ee-format.md §10).

A chat call is in the space ``chat:<conversationId>`` and a meeting's call in
``meet:<meetId>``. While the ``e2ee`` flag is on and that space is end-to-end,
call media is encrypted on the devices with a key the server never has (LiveKit
E2EE, the key from ``space(id).callKey(room)``), so before the server rings
anyone or mints a LiveKit token it asks :func:`call_e2ee`:

- a client that can encrypt the call says so in its request (``"e2ee": true``)
  and gets ``"e2ee": {"space": ..., "epoch": ...}`` in the answer;
- a client that doesn't say so is refused ``409 e2ee_required`` before anything
  happens (nobody rings, no token): the web app then checks it has the key and
  asks again with ``"e2ee": true``;
- the old Android app (``AirdAndroid`` without ``e2ee/1``) is refused with words
  to show: "This call is end-to-end encrypted; join from the browser", and
  ``"e2e": "required-app-update"``.

Nothing on the server records or processes call media: Aird runs no LiveKit
egress, ingress or agents (deploy/livekit/livekit.yaml), and call tokens grant
no recorder, agent or room-record rights (:mod:`aird.plugins.calls.token`).

With the flag off, or for a space that is plain, :func:`call_e2ee` returns None
at once and calls are exactly as before.
"""

from __future__ import annotations

import contextlib
import json
import logging
import re
from collections.abc import Iterator
from typing import Any

logger = logging.getLogger(__name__)

#: The 409's ``error``: the space is end-to-end and the request didn't say it can encrypt.
E2EE_REQUIRED = "e2ee_required"
#: What an old Android app gets beside its words (docs/e2ee-api.md §4).
REQUIRED_APP_UPDATE = "required-app-update"
NO_KEY_TEXT = "This call is end-to-end encrypted, and this device doesn't have its key yet."
OLD_APP_TEXT = "This call is end-to-end encrypted; join from the browser"
CHECK_FAILED_TEXT = "Couldn't check this call's encryption. Try again."

_ANDROID = re.compile(r"AirdAndroid", re.IGNORECASE)
_ANDROID_E2EE = re.compile(r"\be2ee/1\b", re.IGNORECASE)


class CallRefused(Exception):
    """The call can't go ahead from this client: write ``status`` and ``body`` as the answer."""

    def __init__(self, status: int, body: dict[str, Any]) -> None:
        super().__init__(str(body.get("error", "")))
        self.status = status
        self.body = body


def chat_space(conversation_id: str) -> str:
    return f"chat:{conversation_id}"


def meet_space(meet_id: str) -> str:
    return f"meet:{meet_id}"


def on() -> bool:
    """The ``e2ee`` flag (False on any failure)."""
    try:
        from aird.next import keys

        return bool(keys.enabled())
    except Exception:  # noqa: BLE001
        return False


def old_android(user_agent: str | None) -> bool:
    """The Android app before end-to-end support (``AirdAndroid`` without ``e2ee/1``)."""
    agent = str(user_agent or "")
    return bool(_ANDROID.search(agent)) and not _ANDROID_E2EE.search(agent)


def asked_e2ee(body: Any) -> bool:
    """Whether the request says this client encrypts the call (``"e2ee": true``)."""
    return isinstance(body, dict) and body.get("e2ee") is True


@contextlib.contextmanager
def _main(conn: Any) -> Iterator[Any]:
    """*conn*, or a fresh connection to the main database (closed after)."""
    if conn is not None:
        yield conn
        return
    from aird.plugins.collab.schema import collab_conn

    opened = collab_conn()
    if opened is None:
        raise RuntimeError("main database unavailable")
    try:
        yield opened
    finally:
        opened.close()


def _is_e2e(db: Any, space: str) -> bool:
    """Whether *space* is end-to-end now (one row read, as chat does). Raises on database errors."""
    from aird.next import keys

    try:
        keys.require_sealed(db, space, {"probe": "plain"})
    except keys.PlainRejected:
        return True
    return False


def _epoch(db: Any, space: str) -> int:
    """The space's newest epoch, 0 when it can't be read (the devices find it themselves)."""
    try:
        from aird.next import keys

        return int(keys.space_state(db, space).epoch)
    except Exception:  # noqa: BLE001
        logger.debug("calls e2ee: epoch of %s failed", space, exc_info=True)
        return 0


def refusal_old_app() -> CallRefused:
    body = {"error": OLD_APP_TEXT, "detail": OLD_APP_TEXT, "reason": E2EE_REQUIRED, "e2e": REQUIRED_APP_UPDATE}
    return CallRefused(409, body)


def refusal_no_key() -> CallRefused:
    return CallRefused(409, {"error": E2EE_REQUIRED, "detail": NO_KEY_TEXT})


def call_e2ee(conn: Any, space: str, *, asked: bool, user_agent: str | None) -> dict[str, Any] | None:
    """None for a plain call; the token answer's ``e2ee`` for an end-to-end one.

    Raises :class:`CallRefused` when the call is end-to-end and this client can't
    encrypt it (or, with the flag on, when its state can't be read: a call must
    never go out plain by mistake).
    """
    if not space or not on():
        return None
    try:
        with _main(conn) as db:
            if not _is_e2e(db, space):
                return None
            epoch = _epoch(db, space) if asked else 0
    except Exception:  # noqa: BLE001
        logger.warning("calls e2ee: state of %s failed", space, exc_info=True)
        raise CallRefused(503, {"error": "e2ee_unavailable", "detail": CHECK_FAILED_TEXT}) from None
    if old_android(user_agent):
        raise refusal_old_app()
    if not asked:
        raise refusal_no_key()
    out: dict[str, Any] = {"space": space}
    if epoch > 0:
        out["epoch"] = epoch
    return out


def _request_body(handler: Any) -> Any:
    """The request's JSON body, or {} (never an error: a plain call reads its body its own way)."""
    try:
        return json.loads(handler.request.body or b"{}")
    except (ValueError, TypeError, AttributeError):
        return {}


def handler_call_e2ee(handler: Any, conn: Any, space: str, body: Any = None) -> dict[str, Any] | None:
    """:func:`call_e2ee` for a Tornado handler, with its User-Agent and JSON *body* (read here when None).

    Returns the ``e2ee`` dict, None for a plain call, or raises :class:`CallRefused`
    for the caller to write (:func:`write_refusal`). With the flag off it reads nothing.
    """
    if not on():
        return None
    try:
        agent = handler.request.headers.get("User-Agent")
    except Exception:  # noqa: BLE001
        agent = ""
    found = _request_body(handler) if body is None else body
    return call_e2ee(conn, space, asked=asked_e2ee(found), user_agent=agent)


def write_refusal(handler: Any, refused: CallRefused) -> None:
    handler.set_status(refused.status)
    handler.write(refused.body)
