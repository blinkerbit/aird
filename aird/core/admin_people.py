"""Who each person is, for the admin Users page.

Next to the Aird username the page shows:

- Name and Email: from the person's Authentik account. Authentik's
  "Forgot password?" sends its link to that email.
- Recovery email: the address Aird keeps on the user row, which the person
  sees as "Recovery email" on their profile. Enrollment copies the invite's
  address there, so it starts as the invite email, and a change on the
  profile updates it and Authentik together. When the copy is missing, the
  finished invite's address stands in.
- Mailbox: the person's own mailbox, from the mailboxes table.

Authentik is read with one list call per page view, off the IOLoop. A view
waits at most WAIT_SECONDS. When Authentik is slower or down, the page shows
the last answer this worker got and says how old it is, or says Authentik did
not answer. A call that outlives the wait still finishes and keeps its answer
for the next view.
"""

from __future__ import annotations

import asyncio
import hashlib
import itertools
import logging
import time
from typing import Any

from aird.db.invites import normalize_email

logger = logging.getLogger(__name__)

WAIT_SECONDS = 1.5

# One Tornado worker runs one IOLoop, and only that loop touches these.
# "call" numbers each Authentik call, so an older answer never replaces a
# newer one.
_last: dict[str, Any] = {"key": "", "call": 0, "at": 0.0, "people": None}
_running: dict[str, Any] = {"key": "", "call": 0, "future": None}
_calls = itertools.count(1)


def forget() -> None:
    """Drop the remembered answer and any running call (tests use this)."""
    _last.update({"key": "", "call": 0, "at": 0.0, "people": None})
    _running.update({"key": "", "call": 0, "future": None})


def _remember(key: str, call: int, at: float, people: dict[str, dict]) -> None:
    """Keep an answer for later views, unless a later call's is already kept."""
    if _last["key"] == key and _last["call"] >= call:
        return
    _last.update({"key": key, "call": call, "at": at, "people": people})


def _key(base_url: str, token: str) -> str:
    return hashlib.sha256(f"{base_url}\n{token}".encode("utf-8")).hexdigest()


def people_from(users: list[dict]) -> dict[str, dict]:
    """Authentik username -> {"name", "email"}."""
    people: dict[str, dict] = {}
    for item in users or []:
        if not isinstance(item, dict):
            continue
        username = str(item.get("username") or "")
        if not username:
            continue
        people[username] = {
            "name": str(item.get("name") or "").strip(),
            "email": str(item.get("email") or "").strip(),
        }
    return people


def _client_and_key(conn) -> tuple[Any, str] | None:
    from aird.core.authentik_directory import (
        AuthentikClient,
        directory_enabled,
        load_directory,
    )

    if conn is None or not directory_enabled(conn):
        return None
    cfg = load_directory(conn)
    return AuthentikClient(cfg["base_url"], cfg["token"]), _key(cfg["base_url"], cfg["token"])


async def directory_people(
    conn,
    *,
    client: Any = None,
    wait: float = WAIT_SECONDS,
    clock=time.time,
) -> dict:
    """Name and email for each Authentik username.

    Returns {"state", "people", "fetched_at"}. state is "ok" for a fresh
    answer, "stale" when Authentik did not answer in time and an older answer
    is shown, "unavailable" when there is nothing to show, and "off" when Aird
    has no Authentik settings. Tests pass a fake client.
    """
    if client is None:
        try:
            found = _client_and_key(conn)
        except Exception:
            logger.warning("Authentik settings could not be read", exc_info=True)
            return {"state": "unavailable", "people": {}, "fetched_at": None}
        if found is None:
            return {"state": "off", "people": {}, "fetched_at": None}
        client, key = found
    else:
        key = "client:%x" % id(client)

    loop = asyncio.get_running_loop()
    future = _running["future"] if _running["key"] == key else None
    if future is None or future.done() or future.get_loop() is not loop:
        call = next(_calls)
        future = loop.run_in_executor(None, client.list_users)
        _running.update({"key": key, "call": call, "future": future})

        # Keeps the answer of a call that outlives the view's wait.
        def keep(done, key=key, call=call):
            if done.cancelled():
                return
            error = done.exception()
            if error is not None:
                logger.warning("Authentik users were not read: %s", error)
                return
            _remember(key, call, clock(), people_from(done.result()))

        future.add_done_callback(keep)
    else:
        call = _running["call"]

    try:
        users = await asyncio.wait_for(asyncio.shield(future), timeout=wait)
    except Exception:
        pass
    else:
        # Kept here too: asyncio can resume this view before keep() runs, and
        # the next view must already see this answer.
        now = clock()
        people = people_from(users)
        _remember(key, call, now, people)
        return {"state": "ok", "people": people, "fetched_at": now}
    if _last["key"] == key and _last["people"] is not None:
        return {"state": "stale", "people": _last["people"], "fetched_at": _last["at"]}
    return {"state": "unavailable", "people": {}, "fetched_at": None}


def _age(seconds: float) -> str:
    minutes = int(max(0.0, seconds) // 60)
    if minutes < 1:
        return "less than a minute ago"
    if minutes < 60:
        return "1 minute ago" if minutes == 1 else f"{minutes} minutes ago"
    hours = minutes // 60
    return "1 hour ago" if hours == 1 else f"{hours} hours ago"


def directory_note(directory: dict, *, now: float | None = None) -> dict | None:
    """What the page says above the table when Authentik did not answer."""
    state = (directory or {}).get("state")
    if state == "stale":
        at = float(directory.get("fetched_at") or 0.0)
        moment = time.time() if now is None else now
        return {
            "state": "stale",
            "text": "Authentik did not answer in time, so Name and Email are from "
            + _age(moment - at)
            + ".",
        }
    if state == "unavailable":
        return {
            "state": "unavailable",
            "text": "Authentik did not answer in time, so Name and Email are not shown.",
        }
    return None


def _mailboxes(conn) -> dict[str, str]:
    from aird.mail import store

    try:
        rows = store.list_mailboxes(conn)
    except Exception:
        logger.warning("Mailboxes could not be read", exc_info=True)
        return {}
    return {
        str(row.get("username") or ""): str(row.get("address") or "")
        for row in rows
        if row.get("username") and row.get("address")
    }


def _recovery_emails(conn) -> dict[int, str]:
    """User id -> the recovery email Aird keeps on the user row."""
    try:
        cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "email" not in cols:
            return {}
        rows = conn.execute(
            "SELECT id, email FROM users WHERE email IS NOT NULL AND email != ''"
        ).fetchall()
    except Exception:
        logger.debug("recovery emails could not be read", exc_info=True)
        return {}
    return {int(row[0]): normalize_email(str(row[1])) for row in rows if row[1]}


def _invite_emails(conn) -> dict[str, str]:
    """Authentik username -> the address its finished invite went to."""
    try:
        rows = conn.execute(
            "SELECT authentik_username, email FROM invites "
            "WHERE status = 'enrolled' AND authentik_username != '' ORDER BY id"
        ).fetchall()
    except Exception:
        logger.debug("invite emails could not be read", exc_info=True)
        return {}
    return {str(row[0]): normalize_email(str(row[1] or "")) for row in rows if row[0] and row[1]}


def _account_state(directory_state: str, linked: str, found: dict | None) -> str:
    if directory_state == "off":
        return "off"
    if not linked:
        return "unlinked"
    if found is not None:
        return "ok"
    if directory_state == "ok":
        return "missing"
    return "unavailable"


def people_rows(conn, users: list[dict], directory: dict) -> list[dict]:
    """Copies of the user dicts with mailbox, recovery email, and Authentik name and email.

    authentik_state says what the Name and Email cells can show: "ok",
    "unlinked" (no Authentik username on the Aird user), "missing" (Authentik
    has no such user), "unavailable" (Authentik did not answer) or "off".
    recovery_source is "aird" for the user row, "invite" for the finished
    invite, or "". recovery_differs is set when Authentik's email, where
    "Forgot password?" sends, is not the recovery email.
    """
    if not users:
        return []
    mailboxes = _mailboxes(conn) if conn is not None else {}
    recovery = _recovery_emails(conn) if conn is not None else {}
    invited = _invite_emails(conn) if conn is not None else {}
    state = str((directory or {}).get("state") or "off")
    people = (directory or {}).get("people") or {}
    rows = []
    for user in users:
        row = dict(user)
        linked = str(row.get("authentik_username") or "").strip()
        row["mailbox_address"] = mailboxes.get(str(row.get("username") or ""), "")
        try:
            email = recovery.get(int(row.get("id")), "")
        except (TypeError, ValueError):
            email = ""
        source = "aird" if email else ""
        if not email and linked and invited.get(linked):
            email, source = invited[linked], "invite"
        row["recovery_email"] = email
        row["recovery_source"] = source
        found = people.get(linked) if linked else None
        account = _account_state(state, linked, found)
        row["authentik_state"] = account
        row["authentik_name"] = (found or {}).get("name", "")
        row["authentik_email"] = (found or {}).get("email", "")
        row["recovery_differs"] = bool(
            account == "ok"
            and email
            and normalize_email(email) != normalize_email(row["authentik_email"])
        )
        rows.append(row)
    return rows
