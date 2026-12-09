"""Buttons on new-mail notifications: Archive and Mark read, redeemed at ``POST /api/mail/act``.

The tokens are the foundation's (:mod:`aird.next.core.push`): stored hashed,
bound to the person, single-use (one button spends its sibling), a week long.
:func:`buttons_for` describes the buttons; the live bridge hands them to
``aird.next.live.notify(..., push=True, buttons=...)``, which issues the tokens.
:class:`ActHandler` runs the action as the signed-in person with their service
password.
"""

from __future__ import annotations

from typing import Any

from aird.next import flags
from aird.next.core.http import ApiError
from aird.next.core.push import Button, PushActionHandler
from aird.next.mail import creds, upstream
from aird.next.mail import db as mail_db

ENDPOINT = "/api/mail/act"
#: Button action -> (button id, title).
ACTIONS = {"mail.archive": ("archive", "Archive"), "mail.read": ("read", "Mark read")}
MAIL = "urn:ietf:params:jmap:mail"


def buttons_for(account_id: str, email_id: str) -> list[Button]:
    """The buttons of a new-mail push for one message."""
    data = {"accountId": account_id, "emailId": email_id}
    return [Button(id=bid, title=title, endpoint=ENDPOINT, action=action, data=data)
            for action, (bid, title) in ACTIONS.items()]


async def run_action(cred: creds.Credential, action: str, account_id: str, email_id: str) -> None:
    """Archive (``mail.archive``) or mark read (``mail.read``). Raises ApiError / UpstreamError."""
    if action == "mail.read":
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


class ActHandler(PushActionHandler):
    """``POST {"token": "…"}`` from the service worker: 204, or 410 ``token_spent``."""

    flag = flags.MAIL_LIVE
    plugin = "mail"
    max_body_bytes = 4096

    async def act(self, action: str, data: dict[str, Any]) -> None:
        account_id, email_id = data.get("accountId"), data.get("emailId")
        if action not in ACTIONS or not all(
            isinstance(v, str) and upstream.ID_RE.match(v) for v in (account_id, email_id)
        ):
            raise ApiError(400, "bad_request", "bad_action")
        conn = self.db_conn
        username = self.username
        try:
            cred = await creds.get(conn, username)
            await run_action(cred, action, account_id, email_id)
        except creds.CredentialError as exc:
            raise ApiError(503, "unavailable", exc.code, retry_after=60) from None
        except upstream.Unauthorized as exc:
            creds.reject(conn, exc.cred, source="push_action")
            raise ApiError(503, "unavailable", "credential_rejected") from None
        except upstream.UpstreamError as exc:
            mail_db.record_event(conn, "push_action", f"upstream_{exc.code}", username=username, detail=exc.detail)
            raise ApiError(503, "unavailable", "mail_server", retry_after=5) from None


def routes() -> list:
    return [(ENDPOINT, ActHandler)]
