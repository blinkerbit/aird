"""Sealing a chat's old readable messages once it is end-to-end (docs/build-notes/e2ee-built-D.md, "Wave 4").

Messages sent before a conversation became end-to-end stay as they were
stored: plain bodies and captions, plain files, card titles and plain
reactions, all readable on the server. A member's device seals them later,
in the background (web/src/apps/chat/e2ee/seal-history.ts):

* :func:`readable_page` lists the caller's stored messages of the chat that
  still have something readable (:func:`readable_parts`) and that the caller
  may seal (:func:`sealable_by`), newest first;
* the device seals each one as a version 2 message for the chat's current
  epoch (format §6.2; the payload says ``before: {id, from, at}``), its files
  as encrypted objects uploaded in ranges, its reactions as sealed fields;
* :func:`seal` swaps the readable message for its sealed form.

A swap is taken only while the chat is end-to-end, the message is still
readable, the caller is its sender (``not_sender`` otherwise), and the sealed
form is a version 2 meta for the current epoch (the route checks that the
caller is a member, signing with their device). Only a message whose sender is
no longer a member (left, removed, or their account is gone) may be sealed by
any member: nobody else's device can put words in a current member's mouth.
The message's plain reactions ride with it, so the sealing device (the
sender's) writes their sealed form too. The original sender and time stay;
``sealedBy`` and ``sealedAt`` say who sealed it. Nothing readable is left
behind:

* every mailbox holding the message (members, and former members anchored
  for the chat) gets the sealed form; the body, caption, file names, card
  words and plain reactions go, with the message's search rows (FTS5
  ``secure-delete``), and ``PRAGMA secure_delete`` zeroes the deleted bytes;
* the chat copies of its files (``.aird-chats/c/<cid>/…``) are deleted unless
  another stored message still points at them, and the sealed objects move
  beside them, into the files' owner's chat folder (quota follows). A file
  that came from someone's Files stays there (it is their own file);
* mention notifications for the message keep general words ("Ana mentioned
  you"), and queued pushes for it are deleted.

Older free pages (earlier edits of a message overwrote it in place) stay in
the files until a VACUUM: every mailbox changed (``chat:<user>``) and the main
database (notes, pushes) are marked for the nightly one
(:func:`aird.next.keys.vacuum.mark_dirty`).
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sqlite3
import time
from collections.abc import Callable, Iterable
from typing import Any

from aird.constants import CHAT_STORE_FOLDER
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat.files import attachment_entries, delete_upload_if_owned, owner_abs_path, pack_attachments
from aird.plugins.chat.mailbox import mailbox

logger = logging.getLogger(__name__)

#: Messages one seal request may carry; readable messages one page lists; rows one page reads at most.
MAX_BATCH = 20
PAGE = 20
SCAN = 400
#: A claim on a message older than this (ms) whose swap never finished may be taken again.
CLAIM_STALE_MS = 10 * 60 * 1000
#: The same object names the attach route takes (handlers._E2E_OBJECT_NAME).
OBJECT_NAME = re.compile(r"^[A-Za-z0-9_-]{16,64}\.e2e$")
#: Which messages were sealed (a claim per message, so two sealers never swap the same one).
CLAIMS = "chat_e2ee_sealed_messages"
_SCHEMA = (
    f"""CREATE TABLE IF NOT EXISTS {CLAIMS} (
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sealed_by TEXT NOT NULL,
        sealed_at INTEGER NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (conversation_id, message_id)
    )""",
)
#: Metadata a sealed message keeps (ids and usernames only); the rest is rebuilt or dropped.
_KEEP = ("mentions", "mention_all", "mention_direct", "mention_groups", "forwarded_from", "client_id", "klipy")

#: Why one message of a batch was not sealed.
NOT_FOUND = "not_found"
NOT_READABLE = "not_readable"
NOT_SENDER = "not_sender"
BAD_E2E = "bad_e2e"
BAD_EPOCH = "bad_epoch"
BAD_OBJECTS = "bad_objects"
BAD_REACTIONS = "bad_reactions"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def _ensure(conn: Any) -> None:
    for statement in _SCHEMA:
        conn.execute(statement)


# --------------------------------------------------------------------------- what is readable


def readable_parts(msg: dict) -> list[str]:
    """What the server can still read in a stored message: ``body``, ``caption``, ``files``, ``card``, ``reactions``.

    Empty for a message with nothing to seal: version 1 and 2 texts, encrypted
    files, sealed reactions, a GIF from the GIF search without words, and the
    server's own missed-call notes.
    """
    if str(msg.get("msg_type") or "") == "missed":
        return []
    meta = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
    found: list[str] = []
    if not chat_e2ee.is_v2(meta.get("e2e")):
        if chat_e2ee._plain_text(msg.get("body")):
            found.append("body")
        if chat_e2ee._plain_text(meta.get("caption")):
            found.append("caption")
    if any(not att.get("e2e") for att in attachment_entries(meta)):
        found.append("files")
    if chat_e2ee._card_problems(meta.get("card")):
        found.append("card")
    if any(not chat_e2ee.is_sealed(r.get("emoji")) for r in msg.get("reactions") or []):
        found.append("reactions")
    return found


def sealable_by(conn: Any, sealer: str, members: Iterable[str]) -> Callable[[str], bool]:
    """Whose messages *sealer* may seal: their own, and those of senders who are no longer members.

    No longer a member: not among *members* (the chat's members now: left or
    removed), or their account is gone.
    """
    from aird.plugins.chat import db as chat_db

    current = {m for m in members if m}
    gone: dict[str, bool] = {}

    def may(sender: str) -> bool:
        if sender == sealer or sender not in current:
            return True
        if sender not in gone:
            gone[sender] = chat_db.resolve_user_id(conn, sender) is None
        return gone[sender]

    return may


def readable_page(username: str, conversation_id: str, *, before: str | None = None, mine: bool | None = None,
                  limit: int = PAGE, may: Callable[[str], bool] | None = None) -> dict[str, Any]:
    """Up to *limit* of *username*'s stored messages in the chat with something readable, newest first.

    *mine* True lists only the ones *username* sent, False only the others'.
    *may(sender)* (:func:`sealable_by`) leaves out the senders *username* may
    not seal for.
    Answers ``{"messages": [...], "next": <id to pass as before> or None}``;
    each message is as the messages route gives it, with ``readable`` (its
    :func:`readable_parts`). At most :data:`SCAN` stored rows are read per call.
    """
    from aird.plugins.chat import db as chat_db

    limit = max(1, min(int(limit or PAGE), 50))
    with mailbox(username) as box:
        rows = chat_db._list_message_rows(box.conn, conversation_id, before_id=before or None, after_id=None, limit=SCAN)
        rows = list(reversed(rows))
        reactions = chat_db._reactions_map(box.conn, [str(r[0]) for r in rows])
    out: list[dict] = []
    cursor: str | None = None
    for index, row in enumerate(rows):
        cursor = str(row[0])
        msg = chat_db._row_to_message(row, reactions=reactions.get(cursor) or [])
        if mine is not None and (msg["sender_username"] == username) != mine:
            continue
        if may is not None and not may(str(msg["sender_username"] or "")):
            continue
        parts = readable_parts(msg)
        if parts:
            out.append({**msg, "readable": parts})
            if len(out) >= limit:
                more = index < len(rows) - 1 or len(rows) == SCAN
                return {"messages": out, "next": cursor if more else None}
    return {"messages": out, "next": cursor if len(rows) == SCAN else None}


# --------------------------------------------------------------------------- checks


class Refused(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _sealed_epoch(value: str) -> int:
    try:
        return int(value.split(".")[1])
    except (IndexError, ValueError):
        return -1


def _referenced(conn: sqlite3.Connection, rel: str, *, skip: str = "") -> bool:
    """Whether a stored message in this mailbox (other than *skip*) points at *rel*."""
    needle = json.dumps(rel)
    pattern = "%" + needle.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    row = conn.execute(
        "SELECT 1 FROM messages WHERE id != ? AND metadata_json LIKE ? ESCAPE '\\' LIMIT 1", (skip, pattern)
    ).fetchone()
    return row is not None


def _check_object(sealer: str, conversation_id: str, raw: Any, sealer_box: Any) -> str:
    """The sealer's own uploaded object in this chat's folder: its path, or Refused."""
    if not isinstance(raw, str) or "\\" in raw:
        raise Refused(BAD_OBJECTS)
    path = raw.strip().lstrip("/")
    parts = path.split("/")
    if not path.startswith(f"{CHAT_STORE_FOLDER}/c/{conversation_id}/") or ".." in parts or "" in parts:
        raise Refused(BAD_OBJECTS)
    if not OBJECT_NAME.match(parts[-1]):
        raise Refused(BAD_OBJECTS)
    try:
        abs_path = owner_abs_path(sealer, path)
    except ValueError:
        raise Refused(BAD_OBJECTS) from None
    if os.path.islink(abs_path) or not os.path.isfile(abs_path) or not chat_e2ee.is_object_file(abs_path):
        raise Refused(BAD_OBJECTS)
    if _referenced(sealer_box.conn, path):
        raise Refused(BAD_OBJECTS)
    return path


def _plan(msg: dict, item: dict, *, sealer: str, conversation_id: str, epoch: int, sealer_box: Any,
          taken: set[str]) -> dict[str, Any]:
    """Check one sealed form against the stored message; what to write, or Refused."""
    parts = readable_parts(msg)
    if not parts:
        raise Refused(NOT_READABLE)
    meta = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
    raw_e2e = item.get("e2e")
    e2e: dict | None = None
    if raw_e2e is not None:
        try:
            e2e = chat_e2ee.parse_v2(raw_e2e)
        except ValueError:
            raise Refused(BAD_E2E) from None
        if e2e["e"] != epoch:
            raise Refused(BAD_EPOCH)
    elif set(parts) - {"reactions"}:
        # Only a message whose words are already sealed may keep its meta (its reactions are swapped).
        raise Refused(BAD_E2E)
    # Reactions: a sealed form for every plain one, for the current epoch.
    sealed_reactions = item.get("reactions") if isinstance(item.get("reactions"), dict) else {}
    reactions: list[tuple[str, str]] = []
    for r in msg.get("reactions") or []:
        who, emoji = str(r.get("username") or ""), r.get("emoji")
        if chat_e2ee.is_sealed(emoji):
            reactions.append((who, str(emoji)))
            continue
        value = sealed_reactions.get(who)
        if not chat_e2ee.is_sealed(value) or len(value) > chat_e2ee.MAX_SEALED_REACTION:
            raise Refused(BAD_REACTIONS)
        if _sealed_epoch(value) != epoch:
            raise Refused(BAD_EPOCH)
        reactions.append((who, value))
    # Files: each plain one gets one or two objects (the file, its thumbnail), or is gone from disk.
    atts = attachment_entries(meta)
    plain = [i for i, att in enumerate(atts) if not att.get("e2e")]
    missing = item.get("missing") if isinstance(item.get("missing"), list) else []
    objects = item.get("objects") if isinstance(item.get("objects"), list) else []
    if any(not isinstance(i, int) or isinstance(i, bool) or i not in plain for i in missing):
        raise Refused(BAD_OBJECTS)
    sender = str(msg.get("sender_username") or "")
    for i in missing:
        att = atts[i]
        try:
            gone = not os.path.exists(owner_abs_path(str(att.get("owner_username") or sender), str(att.get("owner_rel") or "")))
        except ValueError:
            gone = True
        if not gone:
            raise Refused(BAD_OBJECTS)
    per: dict[int, int] = {}
    placed: list[tuple[int, str]] = []
    for obj in objects:
        of = obj.get("of") if isinstance(obj, dict) else None
        if not isinstance(of, int) or isinstance(of, bool) or of not in plain or of in missing:
            raise Refused(BAD_OBJECTS)
        path = _check_object(sealer, conversation_id, obj.get("path"), sealer_box)
        if path in taken:
            raise Refused(BAD_OBJECTS)
        taken.add(path)
        per[of] = per.get(of, 0) + 1
        placed.append((of, path))
    if any(not 1 <= per.get(i, 0) <= 2 for i in plain if i not in missing):
        raise Refused(BAD_OBJECTS)
    if e2e is None and placed:
        raise Refused(BAD_E2E)
    return {
        "msg": msg, "e2e": e2e, "reactions": reactions, "atts": atts, "plain": plain,
        "placed": placed, "missing": list(missing),
    }


# --------------------------------------------------------------------------- the swap


def _claim(conn: Any, conversation_id: str, message_id: str, sealer: str) -> bool:
    """Take the message for this swap (one sealer at a time, across workers)."""
    now = _now_ms()
    cur = conn.execute(
        f"""INSERT INTO {CLAIMS} (conversation_id, message_id, sealed_by, sealed_at, done) VALUES (?, ?, ?, ?, 0)
            ON CONFLICT(conversation_id, message_id) DO UPDATE SET sealed_by = excluded.sealed_by, sealed_at = excluded.sealed_at
            WHERE {CLAIMS}.done = 0 AND {CLAIMS}.sealed_at < ?""",  # noqa: S608 - fixed names
        (conversation_id, message_id, sealer, now, now - CLAIM_STALE_MS),
    )
    conn.commit()
    return cur.rowcount == 1


def _unclaim(conn: Any, conversation_id: str, message_id: str) -> None:
    conn.execute(f"DELETE FROM {CLAIMS} WHERE conversation_id = ? AND message_id = ? AND done = 0",  # noqa: S608
                 (conversation_id, message_id))
    conn.commit()


def _move_object(sealer: str, owner: str, rel: str, known: Callable[[str], bool]) -> str:
    """Move the sealer's object to the same path in *owner*'s chat folder; who holds it in the end."""
    if not owner or owner == sealer or not known(owner):
        return sealer
    try:
        source = owner_abs_path(sealer, rel)
        target = owner_abs_path(owner, rel)
        if os.path.exists(target):
            return sealer
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.move(source, target)
    except (OSError, ValueError):
        logger.warning("chat e2ee: moving a sealed object to %s failed; it stays with %s", owner, sealer, exc_info=True)
        return sealer
    try:
        parent = os.path.dirname(owner_abs_path(sealer, rel))
        if os.path.isdir(parent) and not os.listdir(parent):
            os.rmdir(parent)
    except (OSError, ValueError):
        pass
    return owner


def _sealed_meta(plan: dict, *, sealer: str, sealed_at: str, holders: dict[str, str]) -> tuple[dict, str]:
    """The metadata and type the sealed message is stored with (without per-mailbox parts)."""
    from aird.plugins.collab.chat_cards import e2e_card

    msg = plan["msg"]
    old = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
    meta: dict[str, Any] = {key: old[key] for key in _KEEP if key in old}
    entries = []
    for _of, rel in plan["placed"]:
        owner = holders[rel]
        try:
            size = os.path.getsize(owner_abs_path(owner, rel))
        except (OSError, ValueError):
            size = 0
        entries.append({
            "original_name": os.path.basename(rel), "owner_username": owner, "owner_rel": rel,
            "size_bytes": int(size), "media_kind": "file", "e2e": 1,
        })
    # Files already encrypted (none in old messages, but kept if there are).
    entries.extend(dict(att) for att in plan["atts"] if att.get("e2e"))
    if entries:
        meta.update(pack_attachments(entries))
    card = old.get("card")
    kind = "file" if entries else "text"
    if isinstance(card, dict) and card.get("kind") and card.get("id"):
        title, snapshot = e2e_card(str(card["kind"]), str(card["id"]), str(card.get("title") or ""), card.get("snapshot"))
        meta["card"] = {"kind": card["kind"], "id": card["id"], "title": title, "snapshot": snapshot}
        kind = "card"
    elif not entries and str(msg.get("msg_type") or "") == "gif" and "klipy" in meta:
        kind = "gif"
    meta["e2e"] = plan["e2e"]
    meta["sealedBy"] = sealer
    meta["sealedAt"] = sealed_at
    return meta, kind


Write = tuple[str, "dict | None", str, list[tuple[str, str]]]


def _write_mailbox(name: str, conversation_id: str, writes: list[Write]) -> bool:
    """Swap the messages in *name*'s mailbox (those it holds); True if any was there.

    A write without metadata keeps the stored message (its words were sealed
    already) and swaps only its reactions.
    """
    from aird.plugins.chat import db as chat_db

    changed = False
    with mailbox(name) as box:
        conn = box.conn
        before = conn.execute("PRAGMA secure_delete").fetchone()
        conn.execute("PRAGMA secure_delete = 1")
        try:
            if box.fts:
                try:
                    conn.execute("INSERT INTO messages_fts(messages_fts, rank) VALUES ('secure-delete', 1)")
                except sqlite3.OperationalError:
                    logger.debug("chat e2ee: FTS5 secure-delete unavailable", exc_info=True)
            for message_id, meta, kind, reactions in writes:
                row = conn.execute(
                    "SELECT metadata_json FROM messages WHERE id = ? AND conversation_id = ?", (message_id, conversation_id)
                ).fetchone()
                if row is None:
                    continue
                if meta is not None:
                    mine = dict(meta)
                    try:
                        stored = json.loads(row[0] or "{}")
                    except json.JSONDecodeError:
                        stored = {}
                    if isinstance(stored, dict) and stored.get("hidden"):
                        mine["hidden"] = True
                    conn.execute(
                        "UPDATE messages SET body = '', msg_type = ?, metadata_json = ? WHERE id = ?",
                        (kind, json.dumps(mine), message_id),
                    )
                    chat_db._fts_delete(box, message_id)
                conn.execute("DELETE FROM reactions WHERE message_id = ?", (message_id,))
                conn.executemany(
                    "INSERT INTO reactions (message_id, username, emoji) VALUES (?, ?, ?)",
                    [(message_id, who, value) for who, value in reactions],
                )
                changed = True
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.execute(f"PRAGMA secure_delete = {int(before[0]) if before and int(before[0]) in (0, 1, 2) else 0}")
        if changed:
            try:
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlite3.Error:
                logger.debug("chat e2ee: checkpoint of %s's mailbox failed", name, exc_info=True)
    return changed


def _general_title(title: str) -> str:
    """ "Ana mentioned you in Family" → "Ana mentioned you" (the chat's name is not kept either)."""
    for words in (" mentioned you in ", " mentioned everyone in "):
        who, sep, _where = title.partition(words)
        if sep:
            return who + words[: -len(" in ")]
    return title


def scrub_notes(conn: Any, conversation_id: str, message_ids: Iterable[str]) -> int:
    """Mention notes for these messages keep general words; their queued pushes go. Returns notes changed."""
    from aird.plugins.chat.mentions import group_key

    changed = 0
    ids = [str(m) for m in message_ids if m]
    if not ids:
        return 0
    conn.execute("PRAGMA secure_delete = ON")
    try:
        for mid in ids:
            group = group_key(conversation_id, mid)
            try:
                rows = conn.execute("SELECT id, title FROM notifications WHERE group_key = ?", (group,)).fetchall()
            except sqlite3.OperationalError:
                rows = []
            for row in rows:
                conn.execute("UPDATE notifications SET title = ?, body = '' WHERE id = ?", (_general_title(str(row[1] or "")), row[0]))
                changed += 1
            try:
                conn.execute(
                    "DELETE FROM notify_outbox WHERE json_extract(payload, '$.message_id') = ? OR json_extract(payload, '$.tag') = ?",
                    (mid, f"aird-n-{group}"),
                )
            except sqlite3.OperationalError:
                pass  # no outbox table yet
        conn.commit()
    finally:
        conn.execute("PRAGMA secure_delete = 0")
    return changed


def _mark_dirty(conn: Any, names: Iterable[str]) -> None:
    """The nightly VACUUM compacts these mailboxes and the main database (old pages may still hold the words)."""
    from aird.next.keys import vacuum

    vacuum.mark_dirty("main", *[f"{vacuum.CHAT}{n}" for n in dict.fromkeys(names) if n], conn=conn)


def holders(conn: Any, conversation_id: str, members: Iterable[str]) -> list[str]:
    """Whose mailboxes may hold the chat's messages: its members and everyone anchored for it (former members too)."""
    from aird.plugins.chat import db as chat_db

    names = list(dict.fromkeys([*members, *chat_e2ee._hints(conn, conversation_id)]))
    return [n for n in names if n and chat_db.resolve_user_id(conn, n) is not None]


def seal(conn: Any, *, sealer: str, conversation_id: str, members: Iterable[str], items: list[dict], epoch: int,
         quota: Callable[[str, int], None] | None = None) -> dict[str, Any]:
    """Swap each readable message in *items* for its sealed form (see the module docstring).

    *items* are ``{"id", "e2e", "reactions": {username: sealed}, "objects":
    [{"path", "of"}], "missing": [index]}`` (checked here; the caller checked
    the chat, the member and the device). *quota(username, delta)* moves
    stored bytes between people. Returns ``{"sealed": [ids], "refused": {id: code}}``.
    """
    from aird.plugins.chat import db as chat_db

    _ensure(conn)
    adjust = quota or (lambda _name, _delta: None)
    sealed_at = _iso_now()
    refused: dict[str, str] = {}
    plans: list[dict] = []
    taken: set[str] = set()
    members = list(members)
    may = sealable_by(conn, sealer, members)
    with mailbox(sealer) as sealer_box:
        for item in items:
            mid = str(item.get("id") or "") if isinstance(item, dict) else ""
            if not mid:
                continue
            msg = chat_db.get_message(sealer, mid)
            if msg is None or msg.get("conversation_id") != conversation_id:
                refused[mid] = NOT_FOUND
                continue
            if not may(str(msg.get("sender_username") or "")):
                # A current member's message: only their own device seals it (their words, and its reactions).
                refused[mid] = NOT_SENDER
                continue
            try:
                plans.append(_plan(msg, item, sealer=sealer, conversation_id=conversation_id, epoch=epoch,
                                   sealer_box=sealer_box, taken=taken))
            except Refused as exc:
                refused[mid] = exc.code
    ready: list[dict] = []
    for plan in plans:
        mid = str(plan["msg"]["id"])
        if _claim(conn, conversation_id, mid, sealer):
            ready.append(plan)
        else:
            refused[mid] = NOT_READABLE
    if not ready:
        _cleanup_refused(sealer, conversation_id, items, refused, adjust)
        return {"sealed": [], "refused": refused}
    boxes = holders(conn, conversation_id, members)

    def known(name: str) -> bool:
        return chat_db.resolve_user_id(conn, name) is not None

    writes: list[Write] = []
    for plan in ready:
        msg = plan["msg"]
        sender = str(msg.get("sender_username") or "")
        held: dict[str, str] = {}
        for of, rel in plan["placed"]:
            owner = str(plan["atts"][of].get("owner_username") or sender)
            where = _move_object(sealer, owner, rel, known)
            held[rel] = where
            if where != sealer:
                try:
                    size = os.path.getsize(owner_abs_path(where, rel))
                except (OSError, ValueError):
                    size = 0
                adjust(sealer, -size)
                adjust(where, size)
        if plan["e2e"] is None:
            writes.append((str(msg["id"]), None, "", plan["reactions"]))
            continue
        meta, kind = _sealed_meta(plan, sealer=sealer, sealed_at=sealed_at, holders=held)
        writes.append((str(msg["id"]), meta, kind, plan["reactions"]))
    changed: list[str] = []
    try:
        for name in boxes:
            if _write_mailbox(name, conversation_id, writes):
                changed.append(name)
    except Exception:
        logger.exception("chat e2ee: sealing in %s failed", conversation_id)
        for plan in ready:
            _unclaim(conn, conversation_id, str(plan["msg"]["id"]))
        raise
    ids = [str(plan["msg"]["id"]) for plan in ready]
    conn.executemany(
        f"UPDATE {CLAIMS} SET done = 1 WHERE conversation_id = ? AND message_id = ?",  # noqa: S608
        [(conversation_id, mid) for mid in ids],
    )
    conn.commit()
    # The readable copies go once every mailbox holds the sealed form.
    for plan in ready:
        _drop_plain_files(plan, conversation_id, boxes, adjust)
    try:
        scrub_notes(conn, conversation_id, ids)
    except sqlite3.Error:
        logger.warning("chat e2ee: scrubbing notes for %s failed", conversation_id, exc_info=True)
    _mark_dirty(conn, changed)
    _cleanup_refused(sealer, conversation_id, items, refused, adjust)
    return {"sealed": ids, "refused": refused}


def _drop_plain_files(plan: dict, conversation_id: str, boxes: list[str], adjust: Callable[[str, int], None]) -> None:
    msg = plan["msg"]
    sender = str(msg.get("sender_username") or "")
    prefix = f"{CHAT_STORE_FOLDER}/c/{conversation_id}/"
    for i in plan["plain"]:
        att = plan["atts"][i]
        owner = str(att.get("owner_username") or sender)
        rel = str(att.get("owner_rel") or "").replace("\\", "/").lstrip("/")
        if not rel.startswith(prefix):
            continue  # a file from the sender's Files: theirs, it stays
        still = False
        for name in boxes:
            with mailbox(name) as box:
                if _referenced(box.conn, rel):
                    still = True
                    break
        if still:
            continue
        try:
            path = owner_abs_path(owner, rel)
            size = os.path.getsize(path) if os.path.isfile(path) else 0
            delete_upload_if_owned(owner_username=owner, owner_rel=rel, conversation_id=conversation_id)
            adjust(owner, -size)
        except (OSError, ValueError):
            logger.debug("chat e2ee: deleting a plain chat copy failed", exc_info=True)


def _cleanup_refused(sealer: str, conversation_id: str, items: list[dict], refused: dict[str, str],
                     adjust: Callable[[str, int], None]) -> None:
    """The objects uploaded for refused messages are the sealer's own and unused: delete them (quota back)."""
    if not refused:
        return
    for item in items:
        if not isinstance(item, dict) or str(item.get("id") or "") not in refused:
            continue
        for obj in item.get("objects") or []:
            rel = obj.get("path") if isinstance(obj, dict) else None
            if not isinstance(rel, str) or not OBJECT_NAME.match(os.path.basename(rel)):
                continue
            rel = rel.strip().lstrip("/")
            if not rel.startswith(f"{CHAT_STORE_FOLDER}/c/{conversation_id}/") or ".." in rel.split("/"):
                continue
            try:
                with mailbox(sealer) as box:
                    if _referenced(box.conn, rel):
                        continue
                path = owner_abs_path(sealer, rel)
                if os.path.isfile(path) and not os.path.islink(path) and chat_e2ee.is_object_file(path):
                    size = os.path.getsize(path)
                    os.remove(path)
                    adjust(sealer, -size)
            except (OSError, ValueError):
                logger.debug("chat e2ee: removing an unused object failed", exc_info=True)
