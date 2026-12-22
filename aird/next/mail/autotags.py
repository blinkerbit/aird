"""Mail's part of automatic tags and @mentions.

At delivery (the live bridge sees ``EmailDelivery``), each new message is
looked at once:

* ``newsletter``: it has a ``List-Unsubscribe`` or ``List-Id`` header;
* ``invite``: it carries a calendar part (``text/calendar``, ``application/ics``
  or an ``.ics`` file);
* ``mentions-me``: Aird's ``X-Aird-Mentions`` header (written by the Aird
  composer, listing the mentioned people who are still in To or Cc) names one
  of the person's addresses, and that address is in To or Cc.

For every rule that holds, :func:`aird.next.tags.auto.apply` records it for
the person (kind ``mail``, key ``<accountId>/<emailId>``); when the rule is on
for them (:func:`aird.next.tags.auto.active`) the mail also gets the keyword
``$aird-<key>`` so lists, search (``tag:``) and other mail apps see it. Keywords
are only written in the person's own account: in a shared mailbox a keyword is
everyone's, and automatic tags are each person's own.

Files attached from Files (``POST /api/mail/files/attach``) are remembered in
``mail_attached_files``. When a request that sends mail goes through the
gateway (``EmailSubmission/set`` create), or a send-later timer sends, the sent
message's attachments are matched to those files by name and size (Stalwart
gives the parts of a stored message new blob ids, so the uploaded blob id can't
be matched), and each matching file gets ``email-attachment`` for the sender.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3
import time
from collections.abc import Iterable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any
from urllib.parse import quote

from aird.next.mail import creds, upstream
from aird.next.mail import db as mail_db

logger = logging.getLogger(__name__)

MAIL = "urn:ietf:params:jmap:mail"
SUBMISSION = "urn:ietf:params:jmap:submission"
MENTIONS_HEADER = "header:X-Aird-Mentions:asAddresses"
LIST_UNSUBSCRIBE = "header:List-Unsubscribe"
LIST_ID = "header:List-Id"
#: What the bridge reads of new mail for tags and mentions, besides its own properties.
DELIVERY_PROPERTIES = ["to", "cc", MENTIONS_HEADER, LIST_UNSUBSCRIBE, LIST_ID, "attachments"]
BODY_PROPERTIES = ["partId", "blobId", "type", "name", "size", "disposition"]
#: Roles whose mail is never tagged at delivery (your own copies).
SKIP_ROLES = frozenset({"sent", "drafts"})
CALENDAR_TYPES = frozenset({"text/calendar", "application/ics"})
#: Files attached from Files are matched to a send for this long.
ATTACHED_TTL_S = 30 * 86400
MAX_ATTACHED_PER_PERSON = 500
#: The send went through; give Stalwart a moment before reading the sent message back.
AFTER_SEND_DELAY_S = 1.0


def email_url(account_id: str, email_id: str) -> str:
    return f"/mail?account={quote(account_id, safe='')}&email={quote(email_id, safe='')}"


def origin_of(account_id: str, email_id: str, subject: Any) -> dict[str, Any]:
    """The tag origin for a message ("From mail ‹subject›")."""
    return {"kind": "mail.email", "id": str(email_id), "accountId": str(account_id),
            "title": str(subject or "")[:300] or "(no subject)", "url": email_url(account_id, email_id)}


@contextmanager
def database() -> Iterator[sqlite3.Connection | None]:
    """A fresh connection to the main database (automatic tags and Notifications live there)."""
    from aird.next.notifications import store

    conn = None
    try:
        conn = store.db()
    except sqlite3.Error:
        logger.warning("mail auto tags: the database could not be opened", exc_info=True)
    try:
        yield conn
    finally:
        if conn is not None:
            conn.close()


# -- what holds for one message -----------------------------------------------


def _addresses(value: Any) -> set[str]:
    out: set[str] = set()
    if isinstance(value, list):
        for item in value:
            if isinstance(item, Mapping):
                email = str(item.get("email") or "").strip().lower()
                if email:
                    out.add(email)
    return out


def _present(value: Any) -> bool:
    if isinstance(value, list):
        return any(_present(item) for item in value)
    return isinstance(value, str) and bool(value.strip())


def is_newsletter(email: Mapping[str, Any]) -> bool:
    return _present(email.get(LIST_UNSUBSCRIBE)) or _present(email.get(LIST_ID))


def is_invite(email: Mapping[str, Any]) -> bool:
    for part in email.get("attachments") or []:
        if not isinstance(part, Mapping):
            continue
        kind = str(part.get("type") or "").split(";", 1)[0].strip().lower()
        if kind in CALENDAR_TYPES or str(part.get("name") or "").lower().endswith(".ics"):
            return True
    return False


def mentions(email: Mapping[str, Any], mine: Iterable[str]) -> bool:
    """The message names one of *mine* in ``X-Aird-Mentions``, and that address is in To or Cc.

    Bcc and addresses no longer on the message never count: the composer
    writes only mentioned people still in To or Cc, and this checks again.
    """
    named = _addresses(email.get(MENTIONS_HEADER))
    if not named:
        return False
    on_it = _addresses(email.get("to")) | _addresses(email.get("cc"))
    own = {str(address).strip().lower() for address in mine if address}
    return bool(named & own & on_it)


def rules_for(email: Mapping[str, Any], mine: Iterable[str]) -> list[str]:
    keys: list[str] = []
    if is_newsletter(email):
        keys.append("newsletter")
    if is_invite(email):
        keys.append("invite")
    if mentions(email, mine):
        keys.append("mentions-me")
    return keys


# -- at delivery ------------------------------------------------------------------


def tag_delivered(conn: sqlite3.Connection | None, username: str, account_id: str, emails: Iterable[Mapping[str, Any]],
                  mine: Iterable[str], *, personal: bool) -> dict[str, dict[str, bool]]:
    """Record the automatic tags of new mail; returns the keywords to set, per email id (personal account only)."""
    from aird.next.tags import auto

    if conn is None:
        return {}
    own = set(mine)
    patches: dict[str, dict[str, bool]] = {}
    active: dict[str, bool] = {}
    for email in emails:
        email_id = str(email.get("id") or "")
        if not upstream.ID_RE.match(email_id) or (email.get("keywords") or {}).get("$draft"):
            continue
        for key in rules_for(email, own):
            auto.apply(conn, username, key, "mail", f"{account_id}/{email_id}",
                       origin_of(account_id, email_id, email.get("subject")))
            if key not in active:
                try:
                    active[key] = auto.active(conn, username, key)
                except sqlite3.Error:
                    active[key] = False
            keyword = auto.mail_keyword(key)
            if personal and active[key] and not (email.get("keywords") or {}).get(keyword):
                patches.setdefault(email_id, {})[f"keywords/{keyword}"] = True
    return patches


async def set_keywords(cred: creds.Credential, account_id: str, patches: Mapping[str, Mapping[str, bool]]) -> None:
    """Write the automatic tags' keywords (one ``Email/set``). The bridge signs in as the person, so it may."""
    if not patches:
        return
    answer = await upstream.call(cred, [MAIL], [
        ["Email/set", {"accountId": account_id, "update": {k: dict(v) for k, v in patches.items()}}, "k"],
    ])
    result = upstream.result(answer, "k")
    refused = result.get("notUpdated") or {}
    if refused:
        logger.info("mail auto tags: %d keyword updates refused for %s", len(refused), cred.username)


def mention_title(email: Mapping[str, Any]) -> tuple[str, str]:
    """("Ravi mentioned you: Lunch?", sender address)."""
    sender = (email.get("from") or [{}])[0] if isinstance(email.get("from"), list) else {}
    sender = sender if isinstance(sender, Mapping) else {}
    who = str(sender.get("name") or sender.get("email") or "Someone").strip()
    subject = str(email.get("subject") or "(no subject)")
    return f"{who} mentioned you: {subject}"[:256], str(sender.get("email") or "").strip().lower()


def sender_username(conn: sqlite3.Connection | None, address: str) -> str:
    """The Aird account behind an address of this server's mail domain, or ''."""
    if conn is None or "@" not in address:
        return ""
    from aird.mail.settings import mail_domain
    from aird.next.refs import people

    local, _sep, domain = address.rpartition("@")
    if domain != mail_domain():
        return ""
    found = people.user(conn, local)
    return str(found["username"]) if found and found.get("active") else ""


def note_mention(conn: sqlite3.Connection | None, username: str, account_id: str, email: Mapping[str, Any], *,
                 alerted: bool) -> dict[str, Any] | None:
    """The Notifications entry (kind ``mention``) for a mail that mentions *username*.

    *alerted*: the new-mail alert already showed and pushed it, so this one
    doesn't push again.
    """
    if conn is None:
        return None
    from aird.next.notifications import store
    from aird.next.refs import mentions as ref_mentions

    email_id = str(email.get("id") or "")
    title, address = mention_title(email)
    actor = sender_username(conn, address)
    if actor and actor.casefold() == username.casefold():
        return None  # mentioning yourself does nothing
    return store.put(
        conn, username, kind=ref_mentions.KIND, group=ref_mentions.group_key("mail.email", f"{account_id}/{email_id}"),
        title=title, body=str(email.get("preview") or "")[:1024], url=email_url(account_id, email_id),
        actors=[actor] if actor else [], push=not alerted,
    )


# -- files attached from Files ------------------------------------------------------


def _ready(conn: sqlite3.Connection) -> sqlite3.Connection:
    return mail_db.ready(conn)  # mail_attached_files is in aird.next.mail.schema


def record_attached(conn: sqlite3.Connection | None, username: str, account_id: str, blob_id: str, rel: str,
                    name: str, size: int) -> None:
    """Remember that *rel* was attached from Files (the attach answered *blob_id*)."""
    if conn is None or not blob_id or not rel:
        return
    try:
        _ready(conn)
        now = time.time()
        conn.execute(
            "INSERT INTO mail_attached_files (username, account_id, blob_id, rel_path, name, size, created_at) "
            "VALUES (?,?,?,?,?,?,?) ON CONFLICT(username, blob_id) DO UPDATE SET rel_path = excluded.rel_path, "
            "name = excluded.name, size = excluded.size, created_at = excluded.created_at",
            (username, account_id[:255], blob_id[:255], rel[:4096], name[:255], int(size), now),
        )
        conn.execute("DELETE FROM mail_attached_files WHERE created_at < ?", (now - ATTACHED_TTL_S,))
        conn.execute(
            "DELETE FROM mail_attached_files WHERE username = ? AND blob_id NOT IN (SELECT blob_id FROM "
            "mail_attached_files WHERE username = ? ORDER BY created_at DESC LIMIT ?)",
            (username, username, MAX_ATTACHED_PER_PERSON),
        )
        conn.commit()
    except sqlite3.Error:
        logger.warning("mail: could not remember an attached file for %s", username, exc_info=True)


def pending_attached(conn: sqlite3.Connection | None, username: str, account_id: str) -> list[dict[str, Any]]:
    if conn is None:
        return []
    try:
        _ready(conn)
        rows = conn.execute(
            "SELECT blob_id, rel_path, name, size FROM mail_attached_files WHERE username = ? AND account_id = ? "
            "AND created_at >= ? ORDER BY created_at DESC",
            (username, account_id, time.time() - ATTACHED_TTL_S),
        ).fetchall()
    except sqlite3.Error:
        return []
    return [{"blobId": r[0], "path": r[1], "name": r[2], "size": int(r[3])} for r in rows]


def match_attached(parts: Iterable[Mapping[str, Any]], pending: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The remembered files among a sent message's attachments, by name and size (each used once)."""
    left = list(pending)
    found: list[dict[str, Any]] = []
    for part in parts:
        if not isinstance(part, Mapping):
            continue
        name, size = str(part.get("name") or ""), part.get("size")
        hit = next((row for row in left if row["name"] == name and row["size"] == size), None)
        if hit is not None:
            left.remove(hit)
            found.append(hit)
    return found


def submitted_ids(body: Mapping[str, Any]) -> list[tuple[str, str]]:
    """``(accountId, emailId)`` of each message a JMAP request submits (real ids only, not ``#creation`` refs)."""
    out: list[tuple[str, str]] = []
    for call in body.get("methodCalls") or []:
        if not (isinstance(call, list) and len(call) == 3 and call[0] == "EmailSubmission/set"):
            continue
        args = call[1] if isinstance(call[1], Mapping) else {}
        account_id = str(args.get("accountId") or "")
        for spec in (args.get("create") or {}).values():
            email_id = str((spec or {}).get("emailId") or "") if isinstance(spec, Mapping) else ""
            if upstream.ID_RE.match(account_id) and upstream.ID_RE.match(email_id):
                out.append((account_id, email_id))
    return out


async def after_send(conn: sqlite3.Connection | None, cred: creds.Credential, account_id: str,
                     email_ids: Iterable[str], *, checked: bool = False) -> list[str]:
    """Tag the files from Files that went out with these messages ``email-attachment``; returns their paths.

    Only messages with a submission count (*checked*: the caller knows it
    went). Matched files are forgotten, so a later send of the same file
    doesn't match again.
    """
    from aird.next.tags import auto

    ids = [i for i in dict.fromkeys(email_ids) if upstream.ID_RE.match(i)]
    pending = pending_attached(conn, cred.username, account_id)
    if conn is None or not ids or not pending:
        return []
    calls: list[list[Any]] = [
        ["Email/get", {"accountId": account_id, "ids": ids, "properties": ["id", "subject", "attachments"],
                       "bodyProperties": ["name", "size", "type"]}, "e"],
    ]
    if not checked:
        calls.insert(0, ["EmailSubmission/query", {"accountId": account_id, "filter": {"emailIds": ids}}, "q"])
    answer = await upstream.call(cred, [MAIL, SUBMISSION], calls)
    if not checked:
        sent = upstream.result(answer, "q").get("ids") or []
        if not sent:
            return []
    tagged: list[str] = []
    for email in upstream.result(answer, "e").get("list") or []:
        if not isinstance(email, Mapping):
            continue
        email_id = str(email.get("id") or "")
        found = match_attached(email.get("attachments") or [], pending)
        for row in found:
            pending.remove(row)
            auto.apply(conn, cred.username, "email-attachment", "file", row["path"],
                       origin_of(account_id, email_id, email.get("subject")))
            tagged.append(row["path"])
            conn.execute("DELETE FROM mail_attached_files WHERE username = ? AND blob_id = ?",
                         (cred.username, row["blobId"]))
        conn.commit()
    return tagged


_tasks: set[asyncio.Task] = set()


def after_send_soon(cred: creds.Credential, body: Mapping[str, Any]) -> None:
    """After a gateway request that submits mail: :func:`after_send` in the background, when files are waiting.

    Never raises: the request it follows has already been answered.
    """
    try:
        _after_send_soon(cred, body)
    except Exception:
        logger.warning("mail: tagging sent files of %s was not started", cred.username, exc_info=True)


def _after_send_soon(cred: creds.Credential, body: Mapping[str, Any]) -> None:
    submitted = submitted_ids(body)
    if not submitted:
        return
    conn = mail_db.conn()
    by_account: dict[str, list[str]] = {}
    for account_id, email_id in submitted:
        by_account.setdefault(account_id, []).append(email_id)
    wanted = {a: ids for a, ids in by_account.items() if pending_attached(conn, cred.username, a)}
    if not wanted:
        return

    async def run() -> None:
        await asyncio.sleep(AFTER_SEND_DELAY_S)
        for account_id, ids in wanted.items():
            try:
                await after_send(mail_db.conn(), cred, account_id, ids)
            except (upstream.UpstreamError, sqlite3.Error):
                logger.info("mail: could not tag files sent by %s", cred.username, exc_info=True)
            except Exception:
                logger.warning("mail: tagging sent files of %s failed", cred.username, exc_info=True)

    task = asyncio.ensure_future(run())
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
