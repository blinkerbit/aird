"""Buttons on mail notifications: ``POST /api/mail/act`` with a signed, single-use token.

The service worker cannot send an XSRF token, so each ``PushAction`` carries a
token that names the person, the action and the message, expires, and works
once (``mail_used_tokens``). When a session cookie comes along it must belong to
the same person. Actions run as that person with their service password.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import time
from typing import Any

from aird.next import flags
from aird.next.core.http import ApiError, NextJsonHandler
from aird.next.mail import creds, upstream
from aird.next.mail import db as mail_db

ENDPOINT = "/api/mail/act"
ACTIONS = {"archive": "Archive", "read": "Mark read"}
TOKEN_TTL_S = 7 * 86400
MAIL = "urn:ietf:params:jmap:mail"


def _key() -> bytes | None:
    from aird.mail.settings import mail_secret

    secret = mail_secret()
    if len(secret) < 16:
        return None
    return hashlib.sha256(b"aird-mail-push-action\0" + secret.encode()).digest()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def make_token(username: str, action: str, account_id: str, email_id: str, *, now: float | None = None) -> str | None:
    """A token for one action on one message, or None when no signing key is set."""
    key = _key()
    if key is None or action not in ACTIONS:
        return None
    claims = {
        "u": username,
        "a": action,
        "acc": account_id,
        "e": email_id,
        "exp": int((now or time.time()) + TOKEN_TTL_S),
        "j": secrets.token_hex(12),
    }
    body = _b64(json.dumps(claims, separators=(",", ":")).encode())
    mac = _b64(hmac.new(key, body.encode(), hashlib.sha256).digest())
    return f"{body}.{mac}"


def actions_for(username: str, account_id: str, email_id: str) -> list[dict[str, str]]:
    """``PushAction`` items for a new-mail notification (empty without a key)."""
    out = []
    for action, title in ACTIONS.items():
        token = make_token(username, action, account_id, email_id)
        if token:
            out.append({"id": action, "title": title, "endpoint": ENDPOINT, "token": token})
    return out


def read_token(token: str, *, now: float | None = None) -> dict[str, Any]:
    """The claims of a valid, unexpired token. Raises ApiError otherwise (not yet marked used)."""
    key = _key()
    if key is None or not isinstance(token, str) or len(token) > 1024 or "." not in token:
        raise ApiError(403, "forbidden", "bad_token")
    body, _, mac = token.partition(".")
    expected = _b64(hmac.new(key, body.encode(), hashlib.sha256).digest())
    if not hmac.compare_digest(mac, expected):
        raise ApiError(403, "forbidden", "bad_token")
    try:
        claims = json.loads(_unb64(body))
    except (ValueError, UnicodeDecodeError):
        raise ApiError(403, "forbidden", "bad_token") from None
    if not isinstance(claims, dict) or claims.get("a") not in ACTIONS:
        raise ApiError(403, "forbidden", "bad_token")
    if float(claims.get("exp") or 0) < (now or time.time()):
        raise ApiError(403, "forbidden", "token_expired")
    for key_name in ("u", "acc", "e", "j"):
        if not isinstance(claims.get(key_name), str) or not claims[key_name]:
            raise ApiError(403, "forbidden", "bad_token")
    if not upstream.ID_RE.match(claims["acc"]) or not upstream.ID_RE.match(claims["e"]):
        raise ApiError(403, "forbidden", "bad_token")
    return claims


def use_once(conn: sqlite3.Connection, jti: str, *, now: float | None = None) -> bool:
    """Mark the token used; False when it already was."""
    mail_db.ready(conn)
    at = now or time.time()
    conn.execute("DELETE FROM mail_used_tokens WHERE used_at < ?", (at - TOKEN_TTL_S - 86400,))
    cur = conn.execute("INSERT OR IGNORE INTO mail_used_tokens (jti, used_at) VALUES (?, ?)", (jti, at))
    conn.commit()
    return cur.rowcount > 0


async def run_action(cred: creds.Credential, action: str, account_id: str, email_id: str) -> None:
    """Archive or mark read. Raises ApiError / UpstreamError."""
    if action == "read":
        update = {"keywords/$seen": True}
    else:
        found = await upstream.call(cred, [MAIL], [
            ["Mailbox/query", {"accountId": account_id, "filter": {"role": "archive"}}, "a"],
            ["Mailbox/query", {"accountId": account_id, "filter": {"role": "inbox"}}, "i"],
            ["Email/get", {"accountId": account_id, "ids": [email_id], "properties": ["mailboxIds"]}, "e"],
        ])
        archive = (upstream.result(found, "a").get("ids") or [None])[0]
        inbox = (upstream.result(found, "i").get("ids") or [None])[0]
        emails = upstream.result(found, "e").get("list") or []
        if not emails:
            raise ApiError(404, "not_found", "message_gone")
        if not archive:
            raise ApiError(409, "conflict", "no_archive_mailbox")
        update = {f"mailboxIds/{archive}": True}
        if inbox and inbox != archive and inbox in (emails[0].get("mailboxIds") or {}):
            update[f"mailboxIds/{inbox}"] = None
    answer = await upstream.call(cred, [MAIL], [
        ["Email/set", {"accountId": account_id, "update": {email_id: update}}, "s"],
    ])
    result = upstream.result(answer, "s")
    if email_id in (result.get("notUpdated") or {}):
        problem = result["notUpdated"][email_id] or {}
        if problem.get("type") == "notFound":
            raise ApiError(404, "not_found", "message_gone")
        raise ApiError(409, "conflict", str(problem.get("type") or "not_updated")[:100])


class ActHandler(NextJsonHandler):
    """``POST {"token": "…"}``; answers ``{"ok": true, "action": …}``."""

    flag = flags.MAIL_LIVE
    allow_anonymous = True  # the token is the authority; a session, if any, must match it
    max_body_bytes = 4096

    def check_xsrf_cookie(self) -> None:  # the service worker cannot send one
        return None

    async def post(self) -> None:
        from aird.plugins.access import user_may_use_plugin

        data = self.json_body()
        claims = read_token(str(data.get("token") or ""))
        username = claims["u"]
        signed_in = self.current_user
        if signed_in:
            from aird.handlers.base_handler import get_username_string_for_db

            if get_username_string_for_db(self) != username:
                raise ApiError(403, "forbidden", "other_person")
        conn = self.db_conn
        if not user_may_use_plugin("mail", username, conn):
            raise ApiError(403, "forbidden", "plugin_not_allowed")
        if not use_once(conn, claims["j"]):
            raise ApiError(409, "conflict", "token_used")
        try:
            cred = await creds.get(conn, username)
            await run_action(cred, claims["a"], claims["acc"], claims["e"])
        except creds.CredentialError as exc:
            raise ApiError(503, "unavailable", exc.code, retry_after=60) from None
        except upstream.Unauthorized as exc:
            creds.reject(conn, exc.cred, source="push_action")
            raise ApiError(503, "unavailable", "credential_rejected") from None
        except upstream.UpstreamError as exc:
            mail_db.record_event(conn, "push_action", f"upstream_{exc.code}", username=username, detail=exc.detail)
            raise ApiError(503, "unavailable", "mail_server", retry_after=5) from None
        self.send_json({"ok": True, "action": claims["a"]})


def routes() -> list:
    return [(r"/api/mail/act", ActHandler)]
