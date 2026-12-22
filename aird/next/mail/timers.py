"""Timer kinds of the Mail section: ``mail.snooze``, ``mail.follow_up``, ``mail.send_later``.

The foundation's queue (worker 0, flag ``next_timers``) calls the handler from
:func:`timer_handlers` with the due row as a wire-schema ``Timer``
(``id, kind, owner, dueAt, payload, state, attempts, lastError``). A handler:

* returns when the work is done (the queue marks the timer ``done``);
* raises :class:`TimerDefer` to run again at ``due_at`` — not a failure, so
  ``attempts`` stays as it is (a send-later timer that fires before Stalwart can
  hold the message, a person whose mail sign-in is being repaired);
* raises :class:`TimerFailed` when retrying cannot help (bad payload, the draft
  is gone, the server refuses the recipients): mark it ``failed`` with the text;
* raises anything else for a failure worth retrying (the mail server is down):
  count an attempt and retry later.

:func:`validate_payload` checks a payload when a timer is created;
:func:`timer_validators` hands it to ``POST /api/timers``, so people can
schedule these kinds themselves and bad payloads are refused up front. Each handler acts as the timer's
owner with their service password, and is safe to run twice.

Payloads::

    mail.snooze      {"accountId", "emailIds": [..≤100], "snoozedMailboxId"?, "returnMailboxId"?,
                      "markUnread"?: true}
    mail.follow_up   {"accountId", "emailId", "since"?: ISO time}
    mail.send_later  {"accountId", "emailId", "identityId", "sendAt": ISO time,
                      "draftsMailboxId"?, "sentMailboxId"?}

Send-later covers delays longer than Stalwart holds messages (the client hands
shorter delays to Stalwart itself with FUTURERELEASE): the timer may fire at any
time before ``sendAt``; the handler defers until the remaining delay fits, then
submits with ``HOLDUNTIL=sendAt`` so the exact time is Stalwart's job. Without
FUTURERELEASE it waits for ``sendAt`` and sends then.

How long Stalwart holds is the smaller of the session's ``maxDelayedSend`` and
:data:`MAX_HOLD_S`: on 1.2.2 the session says 30 days but the SMTP queue refuses
more than 7 (``forbiddenMailFrom`` "Requested release time exceeds maximum of
…"). A refusal like that is read, remembered and turned into a deferral.
"""

from __future__ import annotations

import functools
import logging
import re
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime, timedelta, timezone
from typing import Any

from aird.next.mail import autotags, creds, upstream
from aird.next.mail import db as mail_db

logger = logging.getLogger(__name__)

MAIL = "urn:ietf:params:jmap:mail"
SUBMISSION = "urn:ietf:params:jmap:submission"
KINDS = ("mail.snooze", "mail.follow_up", "mail.send_later")
MAX_EMAILS = 100
#: Submit this long before the hold limit, so a slow queue still fits.
HOLD_SAFETY_S = 600
#: A timer that comes back this much early still submits (well inside HOLD_SAFETY_S).
HOLD_SLACK_S = 60
#: Closer than this to ``sendAt``, send without a hold.
SEND_NOW_S = 30
#: Stalwart's SMTP FUTURERELEASE limit by default (``maxDelayedSend`` can say more).
MAX_HOLD_S = 7 * 86400
_learned_hold_s: int | None = None
_HOLD_SECONDS_RE = re.compile(r"exceeds maximum of (\d+) seconds")
_HOLD_UNTIL_RE = re.compile(r"exceeds maximum of (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))")
#: How long to wait when the person's mail password is missing or refused.
CREDENTIAL_WAIT_S = 1800
#: Give up on a timer this long past its time when it still cannot run.
GIVE_UP_AFTER_S = 7 * 86400
#: Submission errors retrying cannot fix.
FINAL_SUBMISSION_ERRORS = frozenset({
    "forbiddenFrom", "forbiddenMailFrom", "forbiddenToSend", "invalidEmail", "tooManyRecipients",
    "noRecipients", "invalidRecipients", "tooLarge", "invalidProperties",
})

Handler = Callable[[Mapping[str, Any]], Awaitable[None]]


class TimerDefer(Exception):
    """Run this timer again at *due_at* (UTC) instead of finishing it."""

    def __init__(self, due_at: datetime, reason: str = "") -> None:
        super().__init__(reason or "deferred")
        self.due_at = due_at.astimezone(timezone.utc)
        self.reason = reason

    @property
    def due_at_iso(self) -> str:
        """Rounded up to the second, so the timer never comes back a fraction too early."""
        due = self.due_at
        if due.microsecond:
            due = due.replace(microsecond=0) + timedelta(seconds=1)
        return _iso(due)


class TimerFailed(Exception):
    """Do not retry: mark the timer failed with this message."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(value: Any) -> datetime:
    if not isinstance(value, str) or not value or len(value) > 40:
        raise ValueError("expected an ISO 8601 time")
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        raise ValueError("the time needs a zone (use UTC, …Z)")
    return moment.astimezone(timezone.utc)


def _id(payload: Mapping[str, Any], key: str, *, required: bool = True) -> str | None:
    value = payload.get(key)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not upstream.ID_RE.match(value):
        raise ValueError(f"{key} must be a JMAP id")
    return value


def validate_payload(kind: str, payload: Any) -> dict[str, Any]:
    """The payload, checked for *kind*; raises ValueError."""
    if kind not in KINDS:
        raise ValueError(f"unknown timer kind {kind!r}")
    if not isinstance(payload, Mapping):
        raise ValueError("payload must be an object")
    out: dict[str, Any] = {"accountId": _id(payload, "accountId")}
    if kind == "mail.snooze":
        ids = payload.get("emailIds")
        if not isinstance(ids, list) or not ids or len(ids) > MAX_EMAILS:
            raise ValueError(f"emailIds must list 1 to {MAX_EMAILS} ids")
        if not all(isinstance(i, str) and upstream.ID_RE.match(i) for i in ids):
            raise ValueError("emailIds must be JMAP ids")
        out["emailIds"] = list(dict.fromkeys(ids))
        for key in ("snoozedMailboxId", "returnMailboxId"):
            found = _id(payload, key, required=False)
            if found:
                out[key] = found
        out["markUnread"] = payload.get("markUnread", True) is not False
    elif kind == "mail.follow_up":
        out["emailId"] = _id(payload, "emailId")
        if payload.get("since") is not None:
            out["since"] = _iso(parse_time(payload["since"]))
    else:
        out["emailId"] = _id(payload, "emailId")
        out["identityId"] = _id(payload, "identityId")
        out["sendAt"] = _iso(parse_time(payload.get("sendAt")))
        for key in ("draftsMailboxId", "sentMailboxId"):
            found = _id(payload, key, required=False)
            if found:
                out[key] = found
    return out


# -- shared steps -------------------------------------------------------------------


async def _credential(timer: Mapping[str, Any]) -> creds.Credential:
    conn = mail_db.conn()
    owner = str(timer.get("owner") or "")
    if conn is None or not owner:
        raise TimerFailed("no owner")
    try:
        return await creds.get(conn, owner)
    except creds.CredentialError as exc:
        if exc.code == "no_mailbox":
            raise TimerFailed("the owner has no mailbox") from None
        _wait_or_give_up(timer, f"mail sign-in: {exc.code}")
        raise  # unreachable


def _wait_or_give_up(timer: Mapping[str, Any], reason: str) -> None:
    try:
        due = parse_time(timer.get("dueAt"))
    except ValueError:
        due = _now()
    if _now() - due > timedelta(seconds=GIVE_UP_AFTER_S):
        raise TimerFailed(f"gave up: {reason}")
    raise TimerDefer(_now() + timedelta(seconds=CREDENTIAL_WAIT_S), reason)


async def _call(timer: Mapping[str, Any], cred: creds.Credential, using: list[str], calls: list) -> list:
    try:
        return await upstream.call(cred, using, calls)
    except upstream.Unauthorized as exc:
        creds.reject(mail_db.conn(), exc.cred, source="timers")
        upstream.sessions.drop(exc.cred.username)
        _wait_or_give_up(timer, "the mail server refused the service password")
        raise  # unreachable


def _result(answers: list, call_id: str) -> dict[str, Any]:
    for name, args, cid in answers:
        if cid == call_id:
            if name == "error":
                kind = str((args or {}).get("type") or "error")
                if kind in ("accountNotFound", "accountNotSupportedByMethod", "forbidden"):
                    raise TimerFailed(f"mail server: {kind}")
                raise upstream.UpstreamError("method_error", kind)
            return args if isinstance(args, dict) else {}
    raise upstream.UpstreamError("bad_response", f"no answer for {call_id}")


async def _role_mailbox(timer, cred, account_id: str, role: str) -> str | None:
    answer = await _call(timer, cred, [MAIL], [["Mailbox/query", {"accountId": account_id, "filter": {"role": role}},
                                                "m"]])
    ids = _result(answer, "m").get("ids") or []
    return str(ids[0]) if ids else None


def _notice(username: str, *, kind: str, title: str, body: str, url: str, tag: str, entity: dict[str, str]) -> None:
    """In-tab notice plus a web push, unless quiet hours or the person's settings hold the push back.

    The person asked for these reminders, so turning new-mail notices off does not stop them.
    """
    from aird.next.mail import live

    try:
        prefs = live._prefs_source(username) or {}
    except Exception:
        logger.warning("mail notification preferences of %s could not be read", username, exc_info=True)
        prefs = {}
    push = not (live.in_quiet_hours(prefs) or prefs.get("push") is False)
    live.notify(username, kind=kind, title=title[:256], body=body[:1024] or None, url=url, tag=tag[:128],
                entity=entity, push=push)


def _payload(timer: Mapping[str, Any]) -> dict[str, Any]:
    try:
        return validate_payload(str(timer.get("kind")), timer.get("payload"))
    except ValueError as exc:
        raise TimerFailed(f"bad payload: {exc}") from None


# -- mail.snooze --------------------------------------------------------------------


async def handle_snooze(timer: Mapping[str, Any]) -> None:
    from aird.next.mail import live

    payload = _payload(timer)
    cred = await _credential(timer)
    account_id = payload["accountId"]
    back_to = payload.get("returnMailboxId") or await _role_mailbox(timer, cred, account_id, "inbox")
    if not back_to:
        raise TimerFailed("no Inbox to return the mail to")
    answer = await _call(timer, cred, [MAIL], [["Email/get", {
        "accountId": account_id, "ids": payload["emailIds"], "properties": ["id", "mailboxIds", "subject", "keywords"],
    }, "g"]])
    snoozed = payload.get("snoozedMailboxId")
    update: dict[str, dict[str, Any]] = {}
    returned: list[dict[str, Any]] = []
    for email in _result(answer, "g").get("list") or []:
        boxes = email.get("mailboxIds") or {}
        if snoozed and snoozed not in boxes:
            continue  # moved elsewhere meanwhile, or already back: leave it
        patch: dict[str, Any] = {f"mailboxIds/{back_to}": True, "keywords/$snoozed": None}
        if snoozed and snoozed != back_to:
            patch[f"mailboxIds/{snoozed}"] = None
        if payload["markUnread"]:
            patch["keywords/$seen"] = None
        update[str(email["id"])] = patch
        returned.append(email)
    if not update:
        return
    answer = await _call(timer, cred, [MAIL], [["Email/set", {"accountId": account_id, "update": update}, "s"]])
    result = _result(answer, "s")
    failed = {k: v for k, v in (result.get("notUpdated") or {}).items() if (v or {}).get("type") != "notFound"}
    if failed:
        raise upstream.UpstreamError("method_error", f"snooze: {sorted(failed)[:5]} not updated")
    first = returned[0]
    subject = str(first.get("subject") or "(no subject)")
    title = "Snoozed mail is back" if len(returned) == 1 else f"{len(returned)} snoozed messages are back"
    _notice(str(timer["owner"]), kind="mail.snooze", title=title, body=subject if len(returned) == 1 else "",
            url=live.email_url(account_id, str(first["id"])), tag=f"mail:{account_id}:snooze:{first['id']}",
            entity={"kind": "mail.email", "id": str(first["id"]), "accountId": account_id})


# -- mail.follow_up -----------------------------------------------------------------


def _addresses(items: Any) -> set[str]:
    out = set()
    for item in items or []:
        if isinstance(item, Mapping) and isinstance(item.get("email"), str):
            out.add(item["email"].strip().lower())
    return out


async def handle_follow_up(timer: Mapping[str, Any]) -> None:
    from aird.next.mail import live

    payload = _payload(timer)
    cred = await _credential(timer)
    account_id, email_id = payload["accountId"], payload["emailId"]
    answer = await _call(timer, cred, [MAIL, SUBMISSION], [
        ["Email/get", {"accountId": account_id, "ids": [email_id],
                       "properties": ["id", "threadId", "subject", "sentAt", "receivedAt"]}, "e"],
        ["Identity/get", {"accountId": account_id, "properties": ["email"]}, "i"],
    ])
    found = _result(answer, "e").get("list") or []
    if not found:
        return  # the message was deleted: nothing to follow up
    email = found[0]
    mine = {str(i.get("email") or "").lower() for i in _result(answer, "i").get("list") or []}
    mine.add(cred.login.lower())
    since = payload.get("since") or email.get("sentAt") or email.get("receivedAt")
    try:
        since_at = parse_time(since)
    except ValueError:
        since_at = _now() - timedelta(days=30)
    answer = await _call(timer, cred, [MAIL], [
        ["Email/query", {"accountId": account_id, "filter": {"inThread": email["threadId"],
                                                              "after": _iso(since_at)}}, "q"],
        ["Email/get", {"accountId": account_id, "properties": ["id", "from", "receivedAt"],
                       "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"}}, "g"],
    ])
    for reply in _result(answer, "g").get("list") or []:
        if reply.get("id") == email_id:
            continue
        if _addresses(reply.get("from")) - mine:
            return  # someone answered
    subject = str(email.get("subject") or "(no subject)")
    _notice(str(timer["owner"]), kind="mail.follow_up", title="No reply yet", body=subject,
            url=live.email_url(account_id, email_id), tag=f"mail:{account_id}:follow_up:{email_id}",
            entity={"kind": "mail.email", "id": email_id, "accountId": account_id, "title": subject[:512]})


# -- mail.send_later ----------------------------------------------------------------


async def _hold_limit(timer, cred: creds.Credential, account_id: str) -> int:
    """Seconds Stalwart can hold a message for this account (0: no FUTURERELEASE)."""
    try:
        session = await upstream.sessions.get(cred)
    except upstream.Unauthorized as exc:
        creds.reject(mail_db.conn(), exc.cred, source="timers")
        _wait_or_give_up(timer, "the mail server refused the service password")
        raise  # unreachable
    caps = (((session.get("accounts") or {}).get(account_id) or {}).get("accountCapabilities") or {}).get(SUBMISSION)
    if not isinstance(caps, Mapping):
        raise TimerFailed("this account cannot send mail")
    extensions = caps.get("submissionExtensions") or {}
    limit = caps.get("maxDelayedSend")
    if "FUTURERELEASE" not in extensions or not isinstance(limit, int) or limit <= 0:
        return 0
    return min(limit, MAX_HOLD_S if _learned_hold_s is None else _learned_hold_s)


def _refused_hold(problem: Mapping[str, Any]) -> int | None:
    """The hold Stalwart allows, when it refused ``HOLDUNTIL`` as too far ahead."""
    if problem.get("type") != "forbiddenMailFrom":
        return None
    text = str(problem.get("description") or "")
    if found := _HOLD_SECONDS_RE.search(text):
        return int(found.group(1))
    if found := _HOLD_UNTIL_RE.search(text):
        try:
            return max(0, int((parse_time(found.group(1)) - _now()).total_seconds()))
        except ValueError:
            return None
    return None


async def handle_send_later(timer: Mapping[str, Any]) -> None:
    payload = _payload(timer)
    send_at = parse_time(payload["sendAt"])
    cred = await _credential(timer)
    account_id, email_id = payload["accountId"], payload["emailId"]
    remaining = (send_at - _now()).total_seconds()
    hold = False
    if remaining > SEND_NOW_S:
        limit = await _hold_limit(timer, cred, account_id)
        if limit <= 0:
            raise TimerDefer(send_at, "no FUTURERELEASE: send at the time")
        if remaining > limit - HOLD_SAFETY_S + HOLD_SLACK_S:
            raise TimerDefer(send_at - timedelta(seconds=max(limit - HOLD_SAFETY_S, SEND_NOW_S)),
                             "too early for the mail server to hold it")
        hold = True
    answer = await _call(timer, cred, [MAIL, SUBMISSION], [
        ["EmailSubmission/query", {"accountId": account_id, "filter": {"emailIds": [email_id]}}, "q"],
        ["Email/get", {"accountId": account_id, "ids": [email_id],
                       "properties": ["id", "keywords", "mailboxIds", "to", "cc", "bcc"]}, "e"],
        ["Identity/get", {"accountId": account_id, "ids": [payload["identityId"]], "properties": ["id", "email"]},
         "i"],
    ])
    if _result(answer, "q").get("ids"):
        return  # already submitted (an earlier run, or the person sent it)
    emails = _result(answer, "e").get("list") or []
    if not emails:
        raise TimerFailed("the draft is gone")
    email = emails[0]
    if not (email.get("keywords") or {}).get("$draft"):
        raise TimerFailed("the message is no longer a draft")
    identities = _result(answer, "i").get("list") or []
    if not identities:
        raise TimerFailed("the sending identity is gone")
    drafts = payload.get("draftsMailboxId") or await _role_mailbox(timer, cred, account_id, "drafts")
    sent = payload.get("sentMailboxId") or await _role_mailbox(timer, cred, account_id, "sent")
    create: dict[str, Any] = {"emailId": email_id, "identityId": payload["identityId"]}
    if hold:
        recipients = sorted(_addresses(email.get("to")) | _addresses(email.get("cc")) | _addresses(email.get("bcc")))
        if not recipients:
            raise TimerFailed("the draft has no recipients")
        create["envelope"] = {
            "mailFrom": {"email": str(identities[0].get("email") or cred.login),
                         "parameters": {"HOLDUNTIL": _iso(send_at)}},
            "rcptTo": [{"email": address, "parameters": None} for address in recipients],
        }
    patch: dict[str, Any] = {"keywords/$draft": None}
    if sent:
        patch[f"mailboxIds/{sent}"] = True
        if drafts and drafts in (email.get("mailboxIds") or {}):
            patch[f"mailboxIds/{drafts}"] = None
    answer = await _call(timer, cred, [MAIL, SUBMISSION], [
        ["EmailSubmission/set", {"accountId": account_id, "create": {"send": create},
                                 "onSuccessUpdateEmail": {"#send": patch}}, "s"],
    ])
    result = _result(answer, "s")
    problem = (result.get("notCreated") or {}).get("send")
    if problem and hold and (allowed := _refused_hold(problem)) is not None:
        global _learned_hold_s
        # Strictly less than what was just refused, so a clock difference cannot loop.
        allowed = min(allowed, int(remaining) - 1)
        _learned_hold_s = allowed
        logger.info("mail.send_later: the mail server holds mail for at most %ss", allowed)
        raise TimerDefer(send_at - timedelta(seconds=max(allowed - HOLD_SAFETY_S, SEND_NOW_S)),
                         "the mail server cannot hold it that long")
    if problem:
        kind = str((problem or {}).get("type") or "notCreated")
        if kind in FINAL_SUBMISSION_ERRORS:
            raise TimerFailed(f"the mail server refused to send it: {kind}")
        raise upstream.UpstreamError("method_error", f"submission: {kind}")
    try:
        # Files from Files in it get their automatic tag (email-attachment) for the sender.
        await autotags.after_send(mail_db.conn(), cred, account_id, [email_id], checked=True)
    except Exception:
        logger.info("mail.send_later: sent files of %s were not tagged", cred.username, exc_info=True)


def timer_validators() -> dict[str, Callable[[Any], dict[str, Any]]]:
    """Payload checks for ``POST /api/timers``: ``check(payload) -> payload``, raising ValueError."""
    return {kind: functools.partial(validate_payload, kind) for kind in KINDS}


def timer_handlers() -> dict[str, Handler]:
    return {
        "mail.snooze": handle_snooze,
        "mail.follow_up": handle_follow_up,
        "mail.send_later": handle_send_later,
    }
