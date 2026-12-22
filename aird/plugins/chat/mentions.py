"""@mentions in chat: people by name, ``@@groups`` and ``@everyone``.

Chat bodies are end-to-end encrypted, so the browser says whom a message
names. Its ``mentions`` list holds usernames (what old clients send), plus
``@@<name>`` for each group token and ``@everyone``. A plain (unencrypted)
body is read here instead (code spans and web addresses don't count). The
server works out who that is (docs/references-plan.md "@mentions" and item 13):

* a name counts when that person is in the chat;
* ``@@family`` counts the group's members (:func:`aird.next.tags.groups.members`,
  read through the writer, who must be in the group) who are accepted members
  of this chat;
* ``@everyone`` (group chats only) counts every accepted member, at most once
  every :data:`EVERYONE_GAP_S` seconds per chat. A second one inside that
  time is plain text: nobody is told.

What is stored on the message (its metadata, read by every client):
``mentions`` is everyone named, as before (usernames, the writer left out);
``mention_all`` is set when ``@everyone`` counted, and then
``mention_direct`` says who was named on their own or through a group (they
are told even in a muted chat; ``@everyone`` alone reaches a muted chat's
Notifications without a push). ``mention_groups`` keeps the group names used.

Notifications go to Notifications → Mentions, one per message (group
``mention:chat.conversation:<chat>/<message>``), and are logged in
``ref_mention_log``: an edit tells only people newly named and takes back,
within :data:`TAKE_BACK_S` seconds, an unread one for a name it removed;
deleting the message (or the chat) takes back every unread one it sent.
Nothing here raises: a mention that can't be worked out is no mention.
"""

from __future__ import annotations

import html
import logging
import re
import sqlite3
import time
from collections.abc import Iterable
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any, Iterator

logger = logging.getLogger(__name__)

PLACE = "chat.conversation"
KIND = "mention"
EVERYONE = "everyone"
GROUP_PREFIX = "@@"
EVERYONE_TOKEN = "@everyone"
#: ``@everyone`` counts at most once this often per chat.
EVERYONE_GAP_S = 600
#: A mention removed by an edit this soon after it was sent takes its notification back.
TAKE_BACK_S = 60
MAX_ASKED = 50

_LEGACY_RE = re.compile(r"@([A-Za-z0-9_.\-@]+)")
_CODE_RE = re.compile(r"<code>(.*?)</code>", re.S | re.I)

EVERYONE_SCHEMA = """
CREATE TABLE IF NOT EXISTS chat_everyone_log (
    conversation_id TEXT PRIMARY KEY,
    username TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL
)
"""


def _now_ms() -> int:
    return int(time.time() * 1000)


def place_id(conversation_id: str, message_id: str) -> str:
    return f"{conversation_id}/{message_id}"


def group_key(conversation_id: str, message_id: str) -> str:
    return f"mention:{PLACE}:{place_id(conversation_id, message_id)}"


@dataclass(frozen=True)
class Asked:
    """What a message names, before it is checked against the chat."""

    names: tuple[str, ...] = ()
    groups: tuple[str, ...] = ()
    everyone: bool = False

    def __bool__(self) -> bool:
        return bool(self.names or self.groups or self.everyone)


@dataclass(frozen=True)
class Named:
    """Who a message mentions, worked out for its chat."""

    #: Everyone named (the stored ``mentions``), in first-seen order, the writer left out.
    people: tuple[str, ...] = ()
    #: Named on their own or through a group (told even when the chat is muted).
    direct: tuple[str, ...] = ()
    #: ``@everyone`` counted.
    everyone: bool = False
    groups: tuple[str, ...] = field(default=())


def _unique(values: Iterable[str]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(v for v in values if v))


def split(raw: Any) -> Asked:
    """The browser's ``mentions`` list: usernames, ``@@<group>`` and ``@everyone``."""
    names: list[str] = []
    groups: list[str] = []
    everyone = False
    if not isinstance(raw, (list, tuple)):
        return Asked()
    from aird.next.refs import kinds

    for item in list(raw)[:MAX_ASKED]:
        text = str(item or "").strip()
        if not text:
            continue
        if text.startswith(GROUP_PREFIX):
            name = text[len(GROUP_PREFIX):].lower()
            if kinds.valid_name(kinds.GROUP, name):
                groups.append(name)
        elif text == EVERYONE_TOKEN:
            everyone = True
        else:
            names.append(text)
    return Asked(_unique(names), _unique(groups), everyone)


def token_text(body: str) -> str:
    """A stored (plain or formatted) body as text for reading tokens: code stays code."""
    from aird.plugins.chat.sanitize import plain_text

    raw = str(body or "")
    if "<" not in raw:
        return raw
    marked = _CODE_RE.sub(lambda m: "`" + m.group(1).replace("`", "'") + "`", raw)
    return html.unescape(plain_text(marked))


def from_body(body: str) -> Asked:
    """What a plain (unencrypted) body names: its ``@name``, ``@@group`` and ``@everyone`` tokens.

    Names old clients highlighted (``@a.b``, ``@x@y``) still count, unless they
    are in code.
    """
    from aird.next.refs import kinds, tokens

    text = token_text(body)
    names: list[str] = []
    groups: list[str] = []
    everyone = False
    for kind, name in tokens.find(text):
        if kind == kinds.PERSON:
            if name == EVERYONE:
                everyone = True
            else:
                names.append(name)
        elif kind == kinds.GROUP:
            groups.append(name)
    without_code = re.sub(r"`[^`\n]*`", " ", text)
    names += [m.group(1) for m in _LEGACY_RE.finditer(without_code) if m.group(1) != EVERYONE and not m.group(1).startswith("@")]
    return Asked(_unique(names), _unique(groups), everyone)


def _accepted(members: Iterable[dict], sender: str) -> list[str]:
    return [
        str(m.get("username") or "")
        for m in members
        if m.get("username") and str(m.get("username")) != sender and int(m.get("accepted", 1) or 0)
    ]


@contextmanager
def collab(fallback: sqlite3.Connection | None = None) -> Iterator[sqlite3.Connection | None]:
    """A collab connection (closed afterwards), else *fallback* (left open), else None."""
    conn = None
    try:
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
    except Exception:  # noqa: BLE001
        logger.debug("chat mentions: no collab database", exc_info=True)
        conn = None
    if conn is None:
        yield fallback
        return
    try:
        yield conn
    finally:
        conn.close()


def _group_members(conn: Any, name: str, sender: str) -> set[str]:
    from aird.next.refs import kinds, people, registry
    from aird.next.refs.schema import ready

    try:
        entry = registry.lookup(ready(conn), kinds.GROUP, name)
    except Exception:  # noqa: BLE001
        logger.debug("chat mentions: group %s lookup failed", name, exc_info=True)
        return set()
    if entry is None:
        return set()
    gid = str(entry["target_id"])
    # Only a group the writer is in (as the group's chip would show it to them).
    if gid not in people.groups_of(conn, sender):
        return set()
    return people.members(conn, gid, via=sender)


def claim_everyone(conn: Any, conversation_id: str, sender: str, *, now_ms: int | None = None) -> bool:
    """Whether ``@everyone`` may go out in this chat now (and, if so, that it just did)."""
    if conn is None:
        return True
    now = _now_ms() if now_ms is None else now_ms
    try:
        conn.execute(EVERYONE_SCHEMA)
        cur = conn.execute(
            """INSERT INTO chat_everyone_log (conversation_id, username, at) VALUES (?, ?, ?)
               ON CONFLICT(conversation_id) DO UPDATE SET username = excluded.username, at = excluded.at
               WHERE chat_everyone_log.at <= ?""",
            (conversation_id, sender, now, now - EVERYONE_GAP_S * 1000),
        )
        conn.commit()
        return int(cur.rowcount or 0) > 0
    except sqlite3.Error:
        logger.warning("chat mentions: @everyone limit check failed", exc_info=True)
        return False


def expand(
    central: sqlite3.Connection | None,
    *,
    sender: str,
    conversation: dict | None,
    asked: Asked,
    had_everyone: bool = False,
) -> Named:
    """Who *asked* names in *conversation* (see the module docstring). Never raises."""
    if not asked or not conversation:
        return Named()
    members = list(conversation.get("members") or [])
    everyone_here = _accepted(members, sender)
    # Names: anyone in the chat (an invite not yet accepted is named, but nobody is told).
    in_chat = {str(m.get("username") or "") for m in members} - {sender, ""}
    direct = [name for name in asked.names if name in in_chat]
    try:
        needs_db = bool(asked.groups) or (asked.everyone and not had_everyone)
        if needs_db:
            with collab(central) as conn:
                for name in asked.groups:
                    if conn is not None:
                        found = _group_members(conn, name, sender)
                        direct += [u for u in everyone_here if u in found]
                all_ = False
                if asked.everyone and conversation.get("kind") == "group":
                    all_ = had_everyone or claim_everyone(conn, str(conversation.get("id") or ""), sender)
        else:
            all_ = asked.everyone and had_everyone and conversation.get("kind") == "group"
    except Exception:  # noqa: BLE001 - a mention that can't be worked out is no mention
        logger.warning("chat mentions: expanding failed", exc_info=True)
        all_ = False
    direct_t = _unique(direct)
    people = direct_t + tuple(u for u in everyone_here if all_ and u not in direct_t)
    return Named(people=people, direct=direct_t, everyone=all_, groups=asked.groups)


def to_meta(meta: dict, named: Named) -> dict:
    """Write *named* into a message's metadata (``mentions`` always, the rest when used)."""
    meta["mentions"] = list(named.people)
    for key in ("mention_all", "mention_direct", "mention_groups"):
        meta.pop(key, None)
    if named.everyone:
        meta["mention_all"] = True
        meta["mention_direct"] = list(named.direct)
    if named.groups:
        meta["mention_groups"] = list(named.groups)
    return meta


def stored(msg: dict | None) -> Named:
    """What a stored message mentions (old messages: ``mentions`` only)."""
    if not msg:
        return Named()
    meta = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
    people = _unique(str(u) for u in (msg.get("mentions") or meta.get("mentions") or []) if isinstance(u, str))
    everyone = bool(meta.get("mention_all"))
    if everyone:
        direct = _unique(str(u) for u in meta.get("mention_direct") or [] if isinstance(u, str))
    else:
        direct = people
    groups = _unique(str(g) for g in meta.get("mention_groups") or [] if isinstance(g, str))
    return Named(people=people, direct=direct, everyone=everyone, groups=groups)


def asked_again(named: Named) -> Asked:
    """A stored message's mentions as they were asked (to compare an edit with)."""
    return Asked(names=named.direct, groups=named.groups, everyone=named.everyone)


# --------------------------------------------------------------------------- notifications


def _titled(conn: Any, viewer: str, text: str) -> str:
    """Notification text shows titles, not signs (only where the server has the text)."""
    if not text or conn is None or not any(sign in text for sign in ("@", "#", "$$", "%%", "//", ">>", "!!", "~/")):
        return text
    try:
        from aird.next.refs.resolve import plain_text

        return plain_text(conn, viewer, text)
    except Exception:  # noqa: BLE001
        logger.debug("chat mentions: titles for %s failed", viewer, exc_info=True)
        return text


def titled(viewer: str, text: str, conn: Any = None) -> str:
    """:func:`_titled` on its own connection when none is given. Never raises."""
    if conn is not None:
        return _titled(conn, viewer, text)
    if not text or not any(sign in text for sign in ("@", "#", "$$", "%%", "//", ">>", "!!", "~/")):
        return text
    with collab() as own:
        return _titled(own, viewer, text)


def _chat_title(sender: str, conversation_id: str) -> tuple[str, str]:
    """(kind, title) as the writer sees the chat."""
    try:
        from aird.plugins.chat import db as chat_db

        conv = chat_db.get_conversation(sender, conversation_id)
    except Exception:  # noqa: BLE001
        conv = None
    if not conv:
        return "dm", ""
    from aird.plugins.chat import e2ee as chat_e2ee

    return str(conv.get("kind") or "dm"), chat_e2ee.plain_title(conv.get("title"))


def _title_for(who: str, kind: str, where: str, *, everyone_only: bool) -> str:
    if everyone_only:
        return f"{who} mentioned everyone in {where}" if kind == "group" and where else f"{who} mentioned everyone"
    if kind == "group" and where:
        return f"{who} mentioned you in {where}"
    return f"{who} mentioned you"


def _log(conn: Any, conversation_id: str, message_id: str, username: str) -> None:
    from aird.next.refs.schema import ready

    rows = ready(conn)
    rows.execute(
        "INSERT INTO ref_mention_log (place_kind, place_id, username, notif_group, at) VALUES (?,?,?,?,?) "
        "ON CONFLICT(place_kind, place_id, username) DO UPDATE SET notif_group = excluded.notif_group, at = excluded.at",
        (PLACE, place_id(conversation_id, message_id), username, group_key(conversation_id, message_id), _now_ms()),
    )
    rows.commit()


def notify(
    msg: dict,
    *,
    sender: str,
    usernames: Iterable[str],
    named: Named | None = None,
    preview: str = "",
    push: bool = False,
    muted: Iterable[str] = (),
    conn: Any = None,
    sealed: dict | None = None,
) -> list[str]:
    """Put a mention in each person's Notifications (and log it for take-back). Returns who got one.

    *push* asks for a device push too (an edit's new mention; a send already
    pushes the message itself). People in *muted* who were named only through
    ``@everyone`` never get a push. In an end-to-end chat (a version 2
    message, or *sealed* given) the note never names the chat and has no
    body; *sealed* is the device's sealed push (format §8), opened on devices.
    """
    wanted = [u for u in dict.fromkeys(usernames) if u and u != sender]
    if not wanted:
        return []
    named = named or stored(msg)
    direct = set(named.direct)
    quiet = set(muted)
    conversation_id = str(msg.get("conversation_id") or "")
    message_id = str(msg.get("id") or "")
    kind, where = _chat_title(sender, conversation_id)
    from aird.plugins.chat import e2ee as chat_e2ee

    hidden = chat_e2ee.message_is_v2(msg) or sealed is not None
    if hidden:
        # Nothing readable from the chat itself: general words only.
        where, preview = "", ""
    told: list[str] = []
    try:
        from aird.next.notifications import store
        from aird.next.refs import people
    except Exception:  # noqa: BLE001
        return told
    with (collab() if conn is None else _given(conn)) as db:
        if db is None:
            return told
        who = str(msg.get("sender_display_name") or "") or people.name_of(db, sender) or sender
        for username in wanted:
            only_everyone = username not in direct
            try:
                item = store.put(
                    db,
                    username,
                    kind=KIND,
                    group=group_key(conversation_id, message_id),
                    title=_title_for(who, kind, where, everyone_only=only_everyone and named.everyone),
                    body=_titled(db, username, preview)[:1024] if preview else "",
                    url=f"/chat?c={conversation_id}&m={message_id}",
                    actors=[sender],
                    many="{n} mentions",
                    push=push and not (only_everyone and username in quiet),
                    **({"sealed": sealed} if sealed is not None else {}),
                )
                if item is None:
                    continue
                _log(db, conversation_id, message_id, username)
                told.append(username)
            except Exception:  # noqa: BLE001
                logger.debug("chat mentions: note for %s failed", username, exc_info=True)
    return told


@contextmanager
def _given(conn: Any) -> Iterator[Any]:
    yield conn


def take_back(conversation_id: str, message_id: str, usernames: Iterable[str], *, within_s: int | None = TAKE_BACK_S, conn: Any = None) -> list[str]:
    """Take back the unread mention notifications of this message for *usernames*.

    With *within_s*, only those sent at most that long ago (an edit that
    removed a name); None takes back any (the message was deleted).
    """
    wanted = [u for u in dict.fromkeys(usernames) if u]
    if not wanted:
        return []
    gone: list[str] = []
    try:
        from aird.next.notifications import store
        from aird.next.refs.schema import ready
    except Exception:  # noqa: BLE001
        return gone
    with (collab() if conn is None else _given(conn)) as db:
        if db is None:
            return gone
        rows = ready(db)
        now = _now_ms()
        pid = place_id(conversation_id, message_id)
        for username in wanted:
            try:
                logged = rows.execute(
                    "SELECT at, notif_group FROM ref_mention_log WHERE place_kind = ? AND place_id = ? AND username = ?",
                    (PLACE, pid, username),
                ).fetchone()
                if logged is None or (within_s is not None and now - int(logged["at"]) > within_s * 1000):
                    continue
                store.take_back(rows, username, str(logged["notif_group"]), kind=KIND)
                rows.execute(
                    "DELETE FROM ref_mention_log WHERE place_kind = ? AND place_id = ? AND username = ?",
                    (PLACE, pid, username),
                )
                rows.commit()
                gone.append(username)
            except Exception:  # noqa: BLE001
                logger.debug("chat mentions: take back for %s failed", username, exc_info=True)
    return gone


def on_edit(
    before: dict | None, after: dict | None, *, sender: str, muted: Iterable[str] = (), preview: str = "", sealed: dict | None = None
) -> dict[str, list[str]]:
    """An edited message: tell people newly named; take back names removed within a minute."""
    if not after:
        return {"told": [], "taken": []}
    was = set(stored(before).people)
    now = stored(after)
    added = [u for u in now.people if u not in was]
    removed = [u for u in was if u not in set(now.people)]
    conversation_id = str(after.get("conversation_id") or "")
    message_id = str(after.get("id") or "")
    taken = take_back(conversation_id, message_id, removed) if removed else []
    told = notify(after, sender=sender, usernames=added, named=now, preview=preview, push=True, muted=muted, sealed=sealed) if added else []
    return {"told": told, "taken": taken}


def on_deleted(conversation_id: str, message_id: str) -> int:
    """A deleted message: take back every unread mention it sent, and drop its references ("Linked from")."""
    try:
        from aird.next.refs import mentions as refs_mentions
    except Exception:  # noqa: BLE001
        return 0
    with collab() as db:
        if db is None:
            return 0
        try:
            return int(refs_mentions.on_removed(db, PLACE, place_id(conversation_id, message_id)))
        except Exception:  # noqa: BLE001
            logger.warning("chat mentions: take back for a deleted message failed", exc_info=True)
            return 0


def on_chat_deleted(conversation_id: str) -> int:
    """A deleted chat: take back every unread mention its messages sent; drop its references and shares."""
    try:
        from aird.next.notifications import store
        from aird.next.refs import uses
        from aird.next.refs.schema import ready
    except Exception:  # noqa: BLE001
        return 0
    with collab() as db:
        if db is None:
            return 0
        try:
            rows = ready(db)
            prefix = f"{conversation_id}/"
            logged = rows.execute(
                "SELECT username, notif_group, place_id FROM ref_mention_log WHERE place_kind = ? AND substr(place_id, 1, ?) = ?",
                (PLACE, len(prefix), prefix),
            ).fetchall()
            for row in logged:
                store.take_back(rows, str(row["username"]), str(row["notif_group"]), kind=KIND)
            rows.execute(
                "DELETE FROM ref_mention_log WHERE place_kind = ? AND substr(place_id, 1, ?) = ?",
                (PLACE, len(prefix), prefix),
            )
            try:
                rows.execute(EVERYONE_SCHEMA)
                rows.execute("DELETE FROM chat_everyone_log WHERE conversation_id = ?", (conversation_id,))
            except sqlite3.Error:
                pass
            rows.commit()
            uses.place_removed(rows, PLACE, conversation_id)
            return len(logged)
        except Exception:  # noqa: BLE001
            logger.warning("chat mentions: cleaning up a deleted chat failed", exc_info=True)
            return 0
