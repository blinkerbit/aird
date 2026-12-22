"""Groups as people (``@@``): chat groups, access tags and organization groups.

Anywhere people are chosen (an access tag's people, a list's, a poll's or a
line's people) a group can be chosen too, and it stays live: whoever joins gets
access, whoever leaves loses it. Group ids:

``chat:<conversation id>``
    A group chat. Its members who accepted the invite, read from the chat
    mailboxes (every member's mailbox holds the whole member list).
``tag:<user_tags.id>``
    An access tag: its owner, its people and the groups on it (tags in tags at
    most :data:`MAX_DEPTH` levels deep), less its exceptions.
``org:<Authentik group pk>``
    A group the admin keeps in Authentik. Read from Authentik's API and
    remembered for :data:`ORG_TTL_S` seconds; without Authentik there are none.

Rules (docs/references-plan.md, "Groups as people"):

- You may add only a group you are in: an accepted member of the chat, the
  tag's owner, a member of the organization group (or an admin).
- A chat group gives access only while the person who added it is still in it
  (the tag's owner, or whoever put it on a list's people). When they leave,
  they are told once (notifications kind ``tags.group``) and the group pauses.
- A deleted group gives nothing. Exceptions (``user_tag_except``,
  ``collab_people_except``) always win.
- Someone who joins a group and gains access gets one quiet notification;
  leaving sends nothing. :func:`sweep` (job ``tags.groups.sweep``) notices both.

Access checks never trust a cached database answer: membership rows are read
each time; only mailbox reads (:data:`CHAT_TTL_S`) and Authentik
(:data:`ORG_TTL_S`) are remembered.
"""

from __future__ import annotations

import json
import logging
import re
import sqlite3
import threading
import time
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger(__name__)

KINDS = ("chat", "tag", "org")
#: Kinds of people fields that can hold groups (collab_people_groups.kind).
PEOPLE_KINDS = ("list", "poll", "line")
#: Tags inside tags: at most this many levels.
MAX_DEPTH = 3
#: At most this many groups on one tag or one people field.
MAX_GROUPS = 50
CHAT_TTL_S = 5.0
ORG_TTL_S = 300.0
#: After Authentik fails, try again this soon (the last good answer is kept meanwhile).
ORG_RETRY_S = 60.0
NOTIFY_KIND = "tags.group"

_CHAT_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,80}$")
_ORG_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")


class GroupError(ValueError):
    """A group that can't be saved: ``field`` is ``groups`` (unknown or not yours), ``loop``, ``depth`` or ``except``."""

    def __init__(self, field_name: str, group_id: str = "") -> None:
        super().__init__(field_name)
        self.field = field_name
        self.group_id = group_id


@dataclass(frozen=True)
class Chat:
    title: str
    members: frozenset[str]


@dataclass(frozen=True)
class OrgGroup:
    name: str
    members: frozenset[str]


# --------------------------------------------------------------------------- ids


def parse(group_id: Any) -> tuple[str, str] | None:
    """``("chat", cid)`` for ``"chat:cid"``; None for anything else."""
    text = str(group_id or "").strip()
    kind, sep, ref = text.partition(":")
    if not sep or kind not in KINDS or not ref:
        return None
    if kind == "tag" and not (ref.isdigit() and len(ref) <= 12):
        return None
    if kind == "chat" and not _CHAT_ID.match(ref):
        return None
    if kind == "org" and not _ORG_ID.match(ref):
        return None
    return kind, ref


def _ensure(conn: sqlite3.Connection) -> None:
    from aird.db.user_tags import ensure_tag_tables

    ensure_tag_tables(conn)


def _rows(conn: sqlite3.Connection, sql: str, args: Iterable[Any] = ()) -> list[Any]:
    """Rows, or none when the tag tables aren't there (a bare collab database grants nothing)."""
    try:
        return conn.execute(sql, tuple(args)).fetchall()
    except sqlite3.OperationalError:
        return []


def _marks(values: Iterable[Any]) -> str:
    return ",".join("?" for _ in values)


def _keep(wanted: Iterable[Any]) -> str:
    """The "but not these groups" part of a DELETE; nothing when no group is kept.

    (``NOT IN (NULL)`` is never true in SQL, so it would keep every group.)
    """
    marks = _marks(wanted)
    return f" AND group_id NOT IN ({marks})" if marks else ""


# --------------------------------------------------------------------------- caches

_lock = threading.Lock()
_chat_cache: dict[tuple[str, str], tuple[float, dict[str, Chat]]] = {}
#: Someone last seen in each group chat (this worker), so a chat group nobody put anywhere can still be read.
_seen_in: dict[tuple[str, str], str] = {}
_org_cache: dict[str, Any] = {"until": 0.0, "groups": None, "path": None}


def forget(username: str | None = None) -> None:
    """Drop remembered chat memberships (all, or one person's) and the Authentik answer."""
    with _lock:
        if username is None:
            _chat_cache.clear()
            _seen_in.clear()
            _org_cache.update(until=0.0, groups=None, path=None)
            return
        for key in [key for key in _chat_cache if key[1] == username]:
            _chat_cache.pop(key, None)


def _root() -> str:
    import aird.constants as constants

    return str(getattr(constants, "ROOT_DIR", "") or "")


def _chat_on() -> bool:
    from aird.plugins.collab import chat_access

    return bool(chat_access._chat_on())


def my_chats(username: str) -> dict[str, Chat]:
    """Group chats *username* accepted: ``{conversation id: Chat(title, accepted members)}`` (remembered 5 s)."""
    name = str(username or "").strip()
    if not name or not _chat_on():
        return {}
    key = (_root(), name)
    now = time.monotonic()
    with _lock:
        hit = _chat_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    found: dict[str, Chat] = {}
    try:
        from aird.plugins.chat.mailbox import mailbox

        with mailbox(name) as box:
            convs = box.conn.execute(
                """SELECT c.id, c.title FROM conversations c
                   JOIN members m ON m.conversation_id = c.id AND m.username = ?
                   WHERE c.kind = 'group' AND COALESCE(m.accepted, 1) = 1""",
                (name,),
            ).fetchall()
            ids = [str(row[0]) for row in convs]
            people: dict[str, set[str]] = {cid: set() for cid in ids}
            for start in range(0, len(ids), 400):
                chunk = ids[start : start + 400]
                for row in box.conn.execute(
                    f"SELECT conversation_id, username FROM members WHERE COALESCE(accepted, 1) = 1 AND conversation_id IN ({_marks(chunk)})",
                    tuple(chunk),
                ).fetchall():
                    if row[1]:
                        people[str(row[0])].add(str(row[1]))
        found = {str(row[0]): Chat(str(row[1] or "") or "Group", frozenset(people[str(row[0])])) for row in convs}
    except Exception:
        logger.debug("tags.groups: could not read %s's chats", name, exc_info=True)
        return {}
    with _lock:
        _chat_cache[key] = (now + CHAT_TTL_S, found)
        for cid in found:
            _seen_in[(key[0], cid)] = name
    return found


# --------------------------------------------------------------------------- organization groups


def _org_configured(conn: sqlite3.Connection) -> bool:
    try:
        from aird.core.authentik_directory import directory_enabled

        return bool(directory_enabled(conn))
    except Exception:
        return False


def _aird_names(conn: sqlite3.Connection) -> dict[str, str]:
    """Authentik username -> Aird username, for active accounts."""
    out: dict[str, str] = {}
    try:
        rows = conn.execute("SELECT username, authentik_username FROM users WHERE COALESCE(active, 1) = 1").fetchall()
    except sqlite3.Error:
        return out
    for row in rows:
        name = str(row[0] or "")
        if not name:
            continue
        out.setdefault(name, name)
        if row[1]:
            out[str(row[1])] = name
    return out


def _fetch_org(conn: sqlite3.Connection) -> dict[str, OrgGroup]:
    """Every Authentik group with its members as Aird usernames (one paged API read)."""
    from aird.core.authentik_directory import _next_page, _results, client_from_conn

    client = client_from_conn(conn)
    names = _aird_names(conn)
    groups: dict[str, OrgGroup] = {}
    page = 1
    for _ in range(25):
        payload = client._request("GET", f"/core/groups/?include_users=true&page_size=200&page={page}", timeout=8)
        for item in _results(payload):
            pk = str(item.get("pk") or "")
            if not pk or not _ORG_ID.match(pk):
                continue
            members = set()
            for user in item.get("users_obj") or []:
                if isinstance(user, dict) and user.get("is_active", True):
                    aird = names.get(str(user.get("username") or ""))
                    if aird:
                        members.add(aird)
            groups[pk] = OrgGroup(str(item.get("name") or pk), frozenset(members))
        page = _next_page(payload)
        if not page:
            break
    return groups


def org_groups(conn: sqlite3.Connection) -> dict[str, OrgGroup]:
    """Authentik's groups (remembered 5 minutes); empty when Authentik isn't set up or can't be reached."""
    now = time.monotonic()
    with _lock:
        if _org_cache["until"] > now and _org_cache["groups"] is not None:
            return _org_cache["groups"]
        stale = _org_cache["groups"]
    if not _org_configured(conn):
        with _lock:
            _org_cache.update(until=now + ORG_RETRY_S, groups={})
        return {}
    try:
        fresh = _fetch_org(conn)
    except Exception:
        logger.info("tags.groups: Authentik groups could not be read; keeping the last answer")
        with _lock:
            _org_cache.update(until=now + ORG_RETRY_S, groups=stale if stale is not None else {})
        return stale or {}
    with _lock:
        _org_cache.update(until=now + ORG_TTL_S, groups=fresh)
    return fresh


def _org_used(conn: sqlite3.Connection) -> bool:
    return bool(
        _rows(conn, "SELECT 1 FROM user_tag_groups WHERE group_id LIKE 'org:%' LIMIT 1")
        or _rows(conn, "SELECT 1 FROM collab_people_groups WHERE group_id LIKE 'org:%' LIMIT 1")
    )


def _my_orgs(conn: sqlite3.Connection, username: str, *, force: bool = False) -> set[str]:
    """Organization groups *username* is in. Authentik is asked only when some place uses one (or *force*)."""
    if not force and not _org_used(conn):
        return set()
    return {f"org:{pk}" for pk, group in org_groups(conn).items() if username in group.members}


def _tag(conn: sqlite3.Connection, tag_id: int) -> tuple[str, str, bool] | None:
    """(owner, name, automatic) of a tag, or None."""
    try:
        row = conn.execute("SELECT owner_username, name, system_key FROM user_tags WHERE id = ?", (int(tag_id),)).fetchone()
    except sqlite3.OperationalError:
        row = conn.execute("SELECT owner_username, name, NULL FROM user_tags WHERE id = ?", (int(tag_id),)).fetchone()
    if row is None:
        return None
    return str(row[0] or ""), str(row[1] or ""), bool(row[2])


def _excepted_tags(conn: sqlite3.Connection, username: str) -> set[int]:
    return {int(row[0]) for row in _rows(conn, "SELECT tag_id FROM user_tag_except WHERE username = ?", (username,))}


def _tag_except(conn: sqlite3.Connection, tag_id: int) -> set[str]:
    return {str(row[0]) for row in _rows(conn, "SELECT username FROM user_tag_except WHERE tag_id = ?", (int(tag_id),))}


def _direct(conn: sqlite3.Connection, tag_id: int) -> set[str]:
    return {str(row[0]) for row in _rows(conn, "SELECT username FROM user_tag_members WHERE tag_id = ?", (int(tag_id),)) if row[0]}


def _tag_group_ids(conn: sqlite3.Connection, tag_id: int) -> list[str]:
    return [str(row[0]) for row in _rows(conn, "SELECT group_id FROM user_tag_groups WHERE tag_id = ? ORDER BY added_at, group_id", (int(tag_id),))]


def _tag_members(conn: sqlite3.Connection, tag_id: int, depth: int, seen: frozenset[int]) -> set[str]:
    info = _tag(conn, tag_id)
    if info is None or info[2]:
        return set()
    owner = info[0]
    out = {owner} | _direct(conn, tag_id)
    for group_id in _tag_group_ids(conn, tag_id):
        parsed = parse(group_id)
        if parsed is None:
            continue
        kind, ref = parsed
        if kind == "chat":
            # Read from the owner's own chats: once they leave, the group gives nothing.
            chat = my_chats(owner).get(ref)
            if chat is not None:
                out |= chat.members
        elif kind == "org":
            group = org_groups(conn).get(ref)
            if group is not None:
                out |= group.members
        elif depth < MAX_DEPTH and int(ref) not in seen and int(ref) != tag_id:
            child = _tag(conn, int(ref))
            if child is not None and child[0] == owner and not child[2]:
                out |= _tag_members(conn, int(ref), depth + 1, seen | {tag_id})
    out -= _tag_except(conn, tag_id)
    out.add(owner)
    return out


def tag_ids_for(conn: sqlite3.Connection, username: str) -> set[int]:
    """The access tags that include *username*, directly or through a group (never their own, never automatic ones)."""
    name = str(username or "").strip()
    if not name or conn is None:
        return set()
    excepted = _excepted_tags(conn, name)
    found = {int(row[0]) for row in _rows(conn, "SELECT tag_id FROM user_tag_members WHERE username = ?", (name,))}
    kinds = {str(row[0]) for row in _rows(conn, "SELECT DISTINCT substr(group_id, 1, instr(group_id, ':') - 1) FROM user_tag_groups")}
    if kinds & {"chat", "org"}:
        chats = my_chats(name) if "chat" in kinds else {}
        base = [f"chat:{cid}" for cid in chats] + sorted(_my_orgs(conn, name) if "org" in kinds else ())
        for start in range(0, len(base), 400):
            chunk = base[start : start + 400]
            for tag_id, group_id, owner in _rows(
                conn,
                f"""SELECT g.tag_id, g.group_id, ut.owner_username FROM user_tag_groups g
                    JOIN user_tags ut ON ut.id = g.tag_id WHERE g.group_id IN ({_marks(chunk)})""",
                chunk,
            ):
                kind, _sep, ref = str(group_id).partition(":")
                # A chat group counts only while the tag's owner is still in the chat.
                if kind == "chat" and str(owner) not in chats.get(ref, Chat("", frozenset())).members:
                    continue
                found.add(int(tag_id))
    found = _usable(conn, found, name) - excepted
    frontier = set(found)
    if "tag" in kinds:
        for _level in range(MAX_DEPTH - 1):
            if not frontier:
                break
            refs = [f"tag:{tag_id}" for tag_id in sorted(frontier)]
            owners = _owners(conn, frontier)
            new: set[int] = set()
            for start in range(0, len(refs), 400):
                chunk = refs[start : start + 400]
                for tag_id, group_id, owner in _rows(
                    conn,
                    f"""SELECT g.tag_id, g.group_id, ut.owner_username FROM user_tag_groups g
                        JOIN user_tags ut ON ut.id = g.tag_id WHERE g.group_id IN ({_marks(chunk)})""",
                    chunk,
                ):
                    child = int(str(group_id).partition(":")[2])
                    # Tags in tags are the same person's tags only.
                    if owners.get(child) == str(owner) and int(tag_id) not in found:
                        new.add(int(tag_id))
            new = _usable(conn, new, name) - excepted
            found |= new
            frontier = new
    return found


def _owners(conn: sqlite3.Connection, tag_ids: Iterable[int]) -> dict[int, str]:
    ids = sorted({int(t) for t in tag_ids})
    out: dict[int, str] = {}
    for start in range(0, len(ids), 400):
        chunk = ids[start : start + 400]
        for row in _rows(conn, f"SELECT id, owner_username FROM user_tags WHERE id IN ({_marks(chunk)})", chunk):
            out[int(row[0])] = str(row[1] or "")
    return out


def _usable(conn: sqlite3.Connection, tag_ids: set[int], username: str) -> set[int]:
    """Tags that exist, aren't *username*'s own and aren't automatic."""
    ids = sorted(tag_ids)
    out: set[int] = set()
    for start in range(0, len(ids), 400):
        chunk = ids[start : start + 400]
        try:
            rows = conn.execute(
                f"SELECT id, owner_username, system_key FROM user_tags WHERE id IN ({_marks(chunk)})", tuple(chunk)
            ).fetchall()
        except sqlite3.OperationalError:
            rows = [(row[0], row[1], None) for row in _rows(conn, f"SELECT id, owner_username FROM user_tags WHERE id IN ({_marks(chunk)})", chunk)]
        out |= {int(row[0]) for row in rows if str(row[1] or "") != username and not row[2]}
    return out


def includes(conn: sqlite3.Connection, username: str, tag_ids: Iterable[int]) -> set[int]:
    """Which of *tag_ids* include *username* (as :func:`tag_ids_for`), checking direct membership first."""
    ids = {int(t) for t in tag_ids}
    name = str(username or "").strip()
    if not ids or not name or conn is None:
        return set()
    marks = _marks(ids)
    direct = {int(row[0]) for row in _rows(conn, f"SELECT tag_id FROM user_tag_members WHERE username = ? AND tag_id IN ({marks})", (name, *sorted(ids)))}
    direct = _usable(conn, direct, name) - _excepted_tags(conn, name)
    if direct == ids or not _rows(conn, "SELECT 1 FROM user_tag_groups LIMIT 1"):
        return direct
    return direct | (tag_ids_for(conn, name) & ids)


def tag_members(conn: sqlite3.Connection, tag_id: int) -> set[str]:
    """Everyone a tag shares with now: its people and its groups' members, less exceptions (not its owner)."""
    info = _tag(conn, int(tag_id))
    if info is None or info[2]:
        return set()
    return _tag_members(conn, int(tag_id), 1, frozenset()) - {info[0]}


# --------------------------------------------------------------------------- any group


def _anchors(conn: sqlite3.Connection, group_id: str) -> list[str]:
    """People whose mailbox can tell a chat group's members: whoever put the group somewhere."""
    names: list[str] = []
    for row in _rows(
        conn,
        """SELECT ut.owner_username FROM user_tag_groups g JOIN user_tags ut ON ut.id = g.tag_id WHERE g.group_id = ?
           UNION SELECT created_by FROM collab_people_groups WHERE group_id = ?""",
        (group_id, group_id),
    ):
        if row[0] and str(row[0]) not in names:
            names.append(str(row[0]))
    return names


def members(conn: sqlite3.Connection, group_id: str, *, via: str | None = None) -> set[str]:
    """Everyone in a group now (accepted chat members; tags in tags 3 deep; org groups remembered 5 minutes).

    A chat group is read from *via*'s mailbox (who must be in it: pass the
    person writing an ``@@`` mention), else from whoever added it somewhere or
    was last seen in it.
    """
    parsed = parse(group_id)
    if parsed is None or conn is None:
        return set()
    kind, ref = parsed
    if kind == "chat":
        if via:
            chat = my_chats(via).get(ref)
            return set(chat.members) if chat is not None else set()
        chat = _find_chat(conn, ref)
        return set(chat.members) if chat is not None else set()
    if kind == "org":
        group = org_groups(conn).get(ref)
        return set(group.members) if group else set()
    return _tag_members(conn, int(ref), 1, frozenset())


def groups_of(conn: sqlite3.Connection, username: str) -> set[str]:
    """Every group *username* is in: accepted group chats, tags they own or are on, organization groups."""
    name = str(username or "").strip()
    if not name or conn is None:
        return set()
    out = {f"chat:{cid}" for cid in my_chats(name)}
    out |= _my_orgs(conn, name, force=True)
    out |= {f"tag:{tag_id}" for tag_id in tag_ids_for(conn, name)}
    out |= {f"tag:{tag_id}" for tag_id in _own_tag_ids(conn, name)}
    return out


def _own_tag_ids(conn: sqlite3.Connection, username: str) -> set[int]:
    try:
        rows = conn.execute("SELECT id FROM user_tags WHERE owner_username = ? AND system_key IS NULL", (username,)).fetchall()
    except sqlite3.OperationalError:
        rows = _rows(conn, "SELECT id FROM user_tags WHERE owner_username = ?", (username,))
    return {int(row[0]) for row in rows}


def is_member(conn: sqlite3.Connection, username: str, group_id: str) -> bool:
    """Whether *username* is in the group now (a tag's owner is in it)."""
    parsed = parse(group_id)
    name = str(username or "").strip()
    if parsed is None or not name:
        return False
    kind, ref = parsed
    if kind == "chat":
        return ref in my_chats(name)
    if kind == "org":
        group = org_groups(conn).get(ref)
        return bool(group and name in group.members)
    info = _tag(conn, int(ref))
    if info is None or info[2]:
        return False
    return info[0] == name or bool(includes(conn, name, {int(ref)}))


def may_add(conn: sqlite3.Connection, username: str, group_id: str) -> bool:
    """You may add a group only if you are in it: an accepted chat member, the tag's owner, an org member."""
    parsed = parse(group_id)
    name = str(username or "").strip()
    if parsed is None or not name:
        return False
    kind, ref = parsed
    if kind == "chat":
        return ref in my_chats(name)
    if kind == "tag":
        info = _tag(conn, int(ref))
        return info is not None and not info[2] and info[0] == name
    group = org_groups(conn).get(ref)
    return group is not None and name in group.members


def _find_chat(conn: sqlite3.Connection, cid: str, hints: Iterable[str] = ()) -> Chat | None:
    """A group chat as anyone still in it sees it: tries *hints*, the people who added it, then people last seen in it."""
    tried: set[str] = set()
    names = [h for h in hints if h] + _anchors(conn, f"chat:{cid}")
    seen = _seen_in.get((_root(), cid))
    if seen:
        names.append(seen)
    for row in _rows(conn, "SELECT members_json FROM tag_group_state WHERE group_id = ? ORDER BY checked_at DESC LIMIT 3", (f"chat:{cid}",)):
        try:
            names.extend(str(n) for n in json.loads(row[0] or "[]"))
        except (TypeError, ValueError):
            continue
    for name in names:
        if name in tried:
            continue
        tried.add(name)
        if len(tried) > 8:
            break
        chat = my_chats(name).get(cid)
        if chat is not None:
            return chat
    return None


def info(conn: sqlite3.Connection, group_id: str, viewer: str, *, via: str | None = None, title: str = "") -> dict[str, Any]:
    """A group as a people field shows it: ``{id, kind, name, members, state, people?}``.

    ``state`` is ``ok``, ``paused`` (*via*, who added it, has left it) or
    ``gone`` (deleted: shows "Deleted group" and gives nothing). ``people``
    (the names) only for the group's own members.
    """
    parsed = parse(group_id)
    out: dict[str, Any] = {"id": str(group_id), "kind": parsed[0] if parsed else "", "name": title, "members": 0, "state": "gone"}
    if parsed is None:
        return out
    kind, ref = parsed
    people: set[str] = set()
    if kind == "chat":
        anchor = my_chats(via).get(ref) if via else None
        chat = anchor or _find_chat(conn, ref, [viewer])
        if chat is not None:
            people = set(chat.members)
            out.update(_chat_name(ref, chat.title, viewer in people), state="ok" if (anchor is not None or not via) else "paused")
    elif kind == "tag":
        tag = _tag(conn, int(ref))
        if tag is not None and not tag[2]:
            from aird.next.tags import e2ee

            people = _tag_members(conn, int(ref), 1, frozenset())
            # A sealed name: readable fallback in name, the sealed one beside it for people who can open it.
            out.update(e2ee.group_name(conn, int(ref), tag[0], tag[1], viewer if viewer in people else ""), state="ok", owner=tag[0])
    else:
        group = org_groups(conn).get(ref)
        if group is not None:
            people = set(group.members)
            out.update(name=group.name, state="ok")
    out["members"] = len(people)
    if viewer and viewer in people:
        out["people"] = sorted(people, key=str.casefold)
    return out


def _chat_name(cid: str, title: str, member: bool) -> dict[str, Any]:
    """A group chat's name; an end-to-end chat's sealed title as fallback words, the sealed one for its members."""
    from aird.next.tags import e2ee

    if not e2ee.is_sealed(title):
        return {"name": title}
    out: dict[str, Any] = {"name": e2ee.FALLBACK_GROUP_NAME}
    if member:
        out.update(sealedName=title, nameSpace=f"chat:{cid}", nameField=e2ee.CHAT_TITLE_FIELD)
    return out


# --------------------------------------------------------------------------- saving


def _clean_ids(raw: Any) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_GROUPS:
        raise GroupError("groups")
    out: list[str] = []
    for item in raw:
        if parse(item) is None:
            raise GroupError("groups", str(item))
        if str(item).strip() not in out:
            out.append(str(item).strip())
    return out


def clean_names(conn: sqlite3.Connection, raw: Any) -> list[str]:
    """Exception names as the accounts spell them; unknown names are refused (``except``)."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 500 or not all(isinstance(n, str) for n in raw):
        raise GroupError("except")
    out: list[str] = []
    for item in raw:
        name = item.strip()
        if not name:
            continue
        try:
            row = conn.execute("SELECT username FROM users WHERE username = ?", (name,)).fetchone()
            if row is None:
                row = conn.execute("SELECT username FROM users WHERE username = ? COLLATE NOCASE LIMIT 1", (name,)).fetchone()
        except sqlite3.Error:
            row = None
        if row is None:
            raise GroupError("except", name)
        if str(row[0]) not in out:
            out.append(str(row[0]))
    return out


def _title_of(conn: sqlite3.Connection, group_id: str, actor: str) -> str:
    return str(info(conn, group_id, actor, via=actor).get("name") or "")


def _check_nesting(conn: sqlite3.Connection, owner: str, tag_id: int, children: set[int]) -> None:
    """Refuse a loop (A in B in A) and tags in tags more than MAX_DEPTH levels deep."""
    edges: dict[int, set[int]] = {}
    for parent, group_id in _rows(
        conn,
        """SELECT g.tag_id, g.group_id FROM user_tag_groups g JOIN user_tags ut ON ut.id = g.tag_id
           WHERE ut.owner_username = ? AND g.group_id LIKE 'tag:%'""",
        (owner,),
    ):
        edges.setdefault(int(parent), set()).add(int(str(group_id).partition(":")[2]))
    edges[tag_id] = set(children)
    if tag_id in children:
        raise GroupError("loop", f"tag:{tag_id}")
    # A loop: tag_id reachable from one of its children.
    stack, seen = list(children), set()
    while stack:
        node = stack.pop()
        if node == tag_id:
            raise GroupError("loop", f"tag:{tag_id}")
        if node in seen:
            continue
        seen.add(node)
        stack.extend(edges.get(node, ()))

    def height(node: int, trail: frozenset[int]) -> int:
        below = [height(child, trail | {node}) for child in edges.get(node, ()) if child not in trail]
        return 1 + max(below, default=0)

    parents: dict[int, set[int]] = {}
    for parent, kids in edges.items():
        for kid in kids:
            parents.setdefault(kid, set()).add(parent)

    def above(node: int, trail: frozenset[int]) -> int:
        ups = [above(parent, trail | {node}) for parent in parents.get(node, ()) if parent not in trail]
        return 1 + max(ups, default=0)

    if above(tag_id, frozenset()) + height(tag_id, frozenset()) - 1 > MAX_DEPTH:
        raise GroupError("depth", f"tag:{tag_id}")


def set_tag_groups(conn: sqlite3.Connection, owner: str, tag_id: int, group_ids: Any, except_names: Any = None) -> None:
    """Replace a tag's groups (and, if given, its exceptions). Committed. Raises :class:`GroupError`.

    New groups must be ones *owner* may add; groups already on the tag stay
    even if paused. A tag can't hold itself, a loop, or nest more than 3 deep.
    """
    _ensure(conn)
    tag = _tag(conn, int(tag_id))
    if tag is None or tag[0] != owner:
        raise GroupError("groups")
    if tag[2]:
        # Automatic tags never give access: no people, no groups.
        raise GroupError("groups")
    wanted = _clean_ids(group_ids)
    current = {str(row[0]): row for row in _rows(conn, "SELECT group_id, title, created_by, added_at FROM user_tag_groups WHERE tag_id = ?", (int(tag_id),))}
    for group_id in wanted:
        if group_id not in current and not may_add(conn, owner, group_id):
            raise GroupError("groups", group_id)
    children = {int(g.partition(":")[2]) for g in wanted if g.startswith("tag:")}
    _check_nesting(conn, owner, int(tag_id), children)
    excepted = clean_names(conn, except_names) if except_names is not None else None
    now = int(time.time() * 1000)
    added: list[str] = []
    with conn:
        conn.execute(f"DELETE FROM user_tag_groups WHERE tag_id = ?{_keep(wanted)}", (int(tag_id), *wanted))
        for group_id in wanted:
            if group_id in current:
                continue
            conn.execute(
                "INSERT INTO user_tag_groups (tag_id, group_id, title, created_by, added_at) VALUES (?,?,?,?,?)",
                (int(tag_id), group_id, _title_of(conn, group_id, owner)[:200], owner, now),
            )
            added.append(group_id)
        if excepted is not None:
            conn.execute("DELETE FROM user_tag_except WHERE tag_id = ?", (int(tag_id),))
            for name in excepted:
                if name != owner:
                    conn.execute("INSERT OR IGNORE INTO user_tag_except (tag_id, username) VALUES (?, ?)", (int(tag_id), name))
            # An exception wins over being on the tag yourself.
            if excepted:
                conn.execute(
                    f"DELETE FROM user_tag_members WHERE tag_id = ? AND username IN ({_marks(excepted)})", (int(tag_id), *excepted)
                )
        shared = bool(wanted) or bool(_direct(conn, int(tag_id)))
        conn.execute("UPDATE user_tags SET access = ? WHERE id = ?", ("write" if shared else "none", int(tag_id)))
        conn.execute(
            f"DELETE FROM tag_group_state WHERE place_kind = 'tag' AND place_id = ?{_keep(wanted)}",
            (str(int(tag_id)), *wanted),
        )
    for group_id in added:
        _remember(conn, "tag", str(int(tag_id)), group_id, owner)


def tag_groups(conn: sqlite3.Connection, tag_id: int, viewer: str) -> list[dict[str, Any]]:
    """A tag's groups as its people field shows them (see :func:`info`)."""
    tag = _tag(conn, int(tag_id))
    if tag is None:
        return []
    return [
        info(conn, str(row[0]), viewer, via=tag[0], title=str(row[1] or ""))
        for row in _rows(conn, "SELECT group_id, title FROM user_tag_groups WHERE tag_id = ? ORDER BY added_at, group_id", (int(tag_id),))
    ]


def tag_except(conn: sqlite3.Connection, tag_id: int) -> list[str]:
    return sorted(_tag_except(conn, int(tag_id)), key=str.casefold)


# --------------------------------------------------------------------------- list, poll and line people


def set_people_groups(conn: sqlite3.Connection, kind: str, item_id: str, actor: str, group_ids: Any, except_names: Any = None) -> None:
    """Replace the groups on a list's, poll's or line's people (``kind`` list|poll|line). Not committed. Raises :class:`GroupError`.

    The caller checks that *actor* may change the people; new groups must be
    ones *actor* may add. A chat group gives access while *actor* is in it.
    """
    if kind not in PEOPLE_KINDS or not str(item_id or "").strip():
        raise GroupError("groups")
    _ensure(conn)
    wanted = _clean_ids(group_ids)
    current = {str(row[0]) for row in _rows(conn, "SELECT group_id FROM collab_people_groups WHERE kind = ? AND item_id = ?", (kind, item_id))}
    for group_id in wanted:
        if group_id not in current and not may_add(conn, actor, group_id):
            raise GroupError("groups", group_id)
    excepted = clean_names(conn, except_names) if except_names is not None else None
    now = int(time.time() * 1000)
    conn.execute(
        f"DELETE FROM collab_people_groups WHERE kind = ? AND item_id = ?{_keep(wanted)}",
        (kind, item_id, *wanted),
    )
    conn.execute(
        f"DELETE FROM tag_group_state WHERE place_kind = ? AND place_id = ?{_keep(wanted)}",
        (kind, item_id, *wanted),
    )
    added = []
    for group_id in wanted:
        if group_id in current:
            continue
        conn.execute(
            "INSERT INTO collab_people_groups (kind, item_id, group_id, title, created_by, added_at) VALUES (?,?,?,?,?,?)",
            (kind, item_id, group_id, _title_of(conn, group_id, actor)[:200], actor, now),
        )
        added.append(group_id)
    if excepted is not None:
        conn.execute("DELETE FROM collab_people_except WHERE kind = ? AND item_id = ?", (kind, item_id))
        for name in excepted:
            conn.execute("INSERT OR IGNORE INTO collab_people_except (kind, item_id, username) VALUES (?,?,?)", (kind, item_id, name))
    for group_id in added:
        _remember(conn, kind, item_id, group_id, actor, commit=False)


def people_groups(conn: sqlite3.Connection, kind: str, item_id: str, viewer: str) -> list[dict[str, Any]]:
    """The groups on a people field (see :func:`info`)."""
    return [
        info(conn, str(row[0]), viewer, via=str(row[2] or ""), title=str(row[1] or ""))
        for row in _rows(
            conn,
            "SELECT group_id, title, created_by FROM collab_people_groups WHERE kind = ? AND item_id = ? ORDER BY added_at, group_id",
            (kind, item_id),
        )
    ]


def people_except(conn: sqlite3.Connection, kind: str, item_id: str) -> list[str]:
    return sorted(
        (str(row[0]) for row in _rows(conn, "SELECT username FROM collab_people_except WHERE kind = ? AND item_id = ?", (kind, item_id))),
        key=str.casefold,
    )


def _grants(conn: sqlite3.Connection, rows: list[Any], username: str) -> bool:
    chats: dict[str, Chat] | None = None
    for group_id, created_by in rows:
        parsed = parse(group_id)
        if parsed is None:
            continue
        kind, ref = parsed
        if kind == "chat":
            if chats is None:
                chats = my_chats(username)
            chat = chats.get(ref)
            # The chat gives access only while whoever added it is still in it.
            if chat is not None and str(created_by or "") in chat.members:
                return True
        elif kind == "org":
            group = org_groups(conn).get(ref)
            if group is not None and username in group.members:
                return True
        else:
            tag = _tag(conn, int(ref))
            if tag is not None and not tag[2] and tag[0] == str(created_by or "") and (tag[0] == username or includes(conn, username, {int(ref)})):
                return True
    return False


def people_group_grants(conn: sqlite3.Connection, kind: str, item_id: str, username: str) -> bool:
    """Whether one of *username*'s groups is on this list's, poll's or line's people (and no exception names them)."""
    name = str(username or "").strip()
    if not name or not item_id or conn is None:
        return False
    rows = _rows(conn, "SELECT group_id, created_by FROM collab_people_groups WHERE kind = ? AND item_id = ?", (kind, str(item_id)))
    if not rows:
        return False
    if _rows(conn, "SELECT 1 FROM collab_people_except WHERE kind = ? AND item_id = ? AND username = ?", (kind, str(item_id), name)):
        return False
    return _grants(conn, [(row[0], row[1]) for row in rows], name)


def line_grants_in_list(conn: sqlite3.Connection, list_id: str, username: str) -> bool:
    """Whether a group gives *username* one of this list's lines (so they may open the list)."""
    rows = _rows(
        conn,
        """SELECT g.item_id FROM collab_people_groups g JOIN list_items i ON i.id = g.item_id
           WHERE g.kind = 'line' AND i.list_id = ?""",
        (str(list_id),),
    )
    return any(people_group_grants(conn, "line", str(row[0]), username) for row in rows)


def people_item_ids(conn: sqlite3.Connection, kind: str, username: str) -> set[str]:
    """Items of *kind* (list|poll|line) whose people include one of *username*'s groups, for listings."""
    name = str(username or "").strip()
    if not name or conn is None:
        return set()
    rows = _rows(conn, "SELECT item_id, group_id, created_by FROM collab_people_groups WHERE kind = ?", (kind,))
    if not rows:
        return set()
    out: set[str] = set()
    by_item: dict[str, list[tuple[str, str]]] = {}
    for item_id, group_id, created_by in rows:
        by_item.setdefault(str(item_id), []).append((str(group_id), str(created_by or "")))
    excepted = {str(row[0]) for row in _rows(conn, "SELECT item_id FROM collab_people_except WHERE kind = ? AND username = ?", (kind, name))}
    for item_id, groups in by_item.items():
        if item_id not in excepted and _grants(conn, groups, name):
            out.add(item_id)
    return out


def forget_item(conn: sqlite3.Connection, kind: str, item_id: str) -> None:
    """A list, poll or line was deleted: its groups go too (not committed)."""
    for sql in (
        "DELETE FROM collab_people_groups WHERE kind = ? AND item_id = ?",
        "DELETE FROM collab_people_except WHERE kind = ? AND item_id = ?",
        "DELETE FROM tag_group_state WHERE place_kind = ? AND place_id = ?",
    ):
        try:
            conn.execute(sql, (kind, str(item_id)))
        except sqlite3.OperationalError:
            pass


# --------------------------------------------------------------------------- picker


def _token(conn: sqlite3.Connection, username: str, group_id: str, name: str) -> str:
    try:
        from aird.next.refs import registry

        short = registry.mint(conn, kind="group", target_id=group_id, account_id=None, owner=username, title=name)
        if short:
            return "@@" + str(short)
    except Exception:
        logger.debug("tags.groups: no short name for %s", group_id, exc_info=True)
    from aird.next.tags import e2ee
    from aird.plugins.collab.slugs import slugify

    # Never a token made from a sealed name.
    return "@@" + ((slugify(name) if not e2ee.is_sealed(name) else "") or "group")


def search(conn: sqlite3.Connection, username: str, query: str = "", *, limit: int = 20, sealed: bool = False) -> list[dict[str, Any]]:
    """Groups *username* is in, matching *query*, for ``GET /api/refs/groups``.

    A group whose name is sealed (end to end) can't be matched here: it is
    listed when there is no *query*, or always with *sealed* (the browser
    opens ``sealedName`` and matches on the device).
    """
    from aird.next.tags import e2ee

    name = str(username or "").strip()
    if not name:
        return []
    wanted = " ".join(str(query or "").split()).casefold()
    found: list[dict[str, Any]] = []
    for cid, chat in my_chats(name).items():
        found.append({"id": f"chat:{cid}", **_chat_name(cid, chat.title, True), "kind": "chat", "members": len(chat.members)})
    for tag_id in sorted(_own_tag_ids(conn, name) | tag_ids_for(conn, name)):
        tag = _tag(conn, tag_id)
        if tag is None or tag[2]:
            continue
        entry = {"id": f"tag:{tag_id}", **e2ee.group_name(conn, tag_id, tag[0], tag[1], name), "kind": "tag", "members": len(_tag_members(conn, tag_id, 1, frozenset()))}
        if tag[0] != name:
            entry["owner"] = tag[0]
        found.append(entry)
    for pk, group in org_groups(conn).items():
        if name in group.members:
            found.append({"id": f"org:{pk}", "name": group.name, "kind": "org", "members": len(group.members)})
    if wanted:
        found = [entry for entry in found if wanted in entry["name"].casefold() or ("sealedName" in entry and sealed)]
    found.sort(key=lambda entry: (not entry["name"].casefold().startswith(wanted), entry["name"].casefold(), entry["id"]))
    found = found[: max(1, min(int(limit), 50 if not sealed else 200))]
    for entry in found:
        entry["token"] = _token(conn, name, entry["id"], entry.get("sealedName") or entry["name"])
    return found


# --------------------------------------------------------------------------- joining, leaving


def _place(conn: sqlite3.Connection, place_kind: str, place_id: str) -> dict[str, Any] | None:
    """What a group gives access to: {title, owner, url, direct: set, count?}."""
    if place_kind == "tag":
        tag = _tag(conn, int(place_id)) if place_id.isdigit() else None
        if tag is None:
            return None
        from aird.next.tags import e2ee

        links = _rows(conn, "SELECT COUNT(*) FROM user_tag_links WHERE tag_id = ?", (int(place_id),))
        return {
            # Notification words never quote a sealed name.
            "title": e2ee.FALLBACK_TAG if e2ee.is_sealed(tag[1]) else f"#{tag[1]}",
            "owner": tag[0],
            "url": f"/tags?tag={int(place_id)}",
            "direct": _direct(conn, int(place_id)),
            "except": _tag_except(conn, int(place_id)),
            "count": int(links[0][0]) if links else 0,
        }
    table = {"list": ("collab_lists", "title", "list_participants", "list_id", "/lists?id="), "poll": ("polls", "question", "poll_participants", "poll_id", "/polls?id=")}
    lookup = place_id
    if place_kind == "line":
        row = _rows(conn, "SELECT list_id FROM list_items WHERE id = ?", (place_id,))
        if not row:
            return None
        lookup = str(row[0][0])
    spec = table["list" if place_kind == "line" else place_kind] if place_kind in ("list", "poll", "line") else None
    if spec is None:
        return None
    row = _rows(conn, f"SELECT {spec[1]}, organizer FROM {spec[0]} WHERE id = ?", (lookup,))  # noqa: S608 - fixed names
    if not row:
        return None
    direct = {str(r[0]) for r in _rows(conn, f"SELECT username FROM {spec[2]} WHERE {spec[3]} = ?", (lookup,))}  # noqa: S608
    excepted = {str(r[0]) for r in _rows(conn, "SELECT username FROM collab_people_except WHERE kind = ? AND item_id = ?", (place_kind, place_id))}
    from aird.next.tags import e2ee

    title = e2ee.readable(row[0][0], "")
    return {"title": title, "owner": str(row[0][1] or ""), "url": spec[4] + lookup, "direct": direct, "except": excepted}


def _notify(conn: sqlite3.Connection, username: str, *, group: str, title: str, body: str = "", url: str = "", push: bool = False) -> None:
    try:
        from aird.next.notifications import store

        # The feed only keeps kinds it knows; "tags.group" belongs with shares.
        store.GROUP_OF.setdefault(NOTIFY_KIND, "shares")
        store.put(conn, username, kind=NOTIFY_KIND, group=group, title=title, body=body, url=url, push=push)
    except Exception:
        logger.debug("tags.groups: notification for %s failed", username, exc_info=True)


def _remember(conn: sqlite3.Connection, place_kind: str, place_id: str, group_id: str, anchor: str, *, commit: bool = True) -> None:
    """Note who is in a group now, so only later joiners hear about it."""
    try:
        people = members(conn, group_id, via=anchor if group_id.startswith("chat:") else None)
        conn.execute(
            """INSERT INTO tag_group_state (place_kind, place_id, group_id, members_json, paused, checked_at)
               VALUES (?,?,?,?,0,?) ON CONFLICT(place_kind, place_id, group_id) DO UPDATE SET
               members_json = excluded.members_json, paused = 0, checked_at = excluded.checked_at""",
            (place_kind, place_id, group_id, json.dumps(sorted(people)), int(time.time() * 1000)),
        )
        if commit:
            conn.commit()
    except sqlite3.Error:
        logger.debug("tags.groups: could not remember %s", group_id, exc_info=True)


def _snapshots(conn: sqlite3.Connection, place_kind: str, place_id: str, *, besides: str) -> set[str]:
    """Who the place's other (unpaused) groups held when last looked at."""
    out: set[str] = set()
    for raw, in _rows(
        conn,
        "SELECT members_json FROM tag_group_state WHERE place_kind = ? AND place_id = ? AND group_id != ? AND paused = 0",
        (place_kind, place_id, besides),
    ):
        try:
            out.update(str(n) for n in json.loads(raw or "[]"))
        except (TypeError, ValueError):
            continue
    return out


def _save_state(conn: sqlite3.Connection, place_kind: str, place_id: str, group_id: str, people: set[str], paused: bool) -> None:
    conn.execute(
        """INSERT INTO tag_group_state (place_kind, place_id, group_id, members_json, paused, checked_at)
           VALUES (?,?,?,?,?,?) ON CONFLICT(place_kind, place_id, group_id) DO UPDATE SET
           members_json = excluded.members_json, paused = excluded.paused, checked_at = excluded.checked_at""",
        (place_kind, place_id, group_id, json.dumps(sorted(people)), 1 if paused else 0, int(time.time() * 1000)),
    )
    conn.commit()


def _check_one(conn: sqlite3.Connection, place_kind: str, place_id: str, group_id: str, anchor: str, title: str) -> None:
    from aird.next.tags import e2ee

    parsed = parse(group_id)
    place = _place(conn, place_kind, place_id)
    if parsed is None or place is None:
        return
    title = e2ee.readable(title, "")
    state = _rows(conn, "SELECT members_json, paused FROM tag_group_state WHERE place_kind = ? AND place_id = ? AND group_id = ?", (place_kind, place_id, group_id))
    try:
        before: set[str] | None = set(json.loads(state[0][0])) if state else None
    except (TypeError, ValueError):
        before = set()
    was_paused = bool(state and state[0][1])
    if parsed[0] == "chat":
        chat = my_chats(anchor).get(parsed[1]) if anchor else None
        if chat is None:
            # Gone for the person who added it. If others still have the chat, they left it.
            still = _find_chat(conn, parsed[1], sorted(before or ()))
            if still is not None:
                if not was_paused and anchor:
                    _notify(
                        conn,
                        anchor,
                        group=f"{NOTIFY_KIND}:left:{place_kind}:{place_id}:{group_id}",
                        title=f"You left {e2ee.readable(still.title, '') or title or e2ee.FALLBACK_GROUP}, so its members no longer get {place['title']} access",
                        url=place["url"],
                    )
                # Keep who was in it, so coming back doesn't count everyone as new.
                _save_state(conn, place_kind, place_id, group_id, before or set(), True)
            else:
                _save_state(conn, place_kind, place_id, group_id, set(), False)
            return
        current = set(chat.members)
    else:
        current = members(conn, group_id)
    if before is not None:
        had = before | place["direct"] | place["except"] | {place["owner"], anchor} | _snapshots(conn, place_kind, place_id, besides=group_id)
        for person in sorted(current - had):
            if place_kind == "tag":
                count = int(place.get("count") or 0)
                if not count:
                    continue
                text = f"You can now open {count} item{'s' if count != 1 else ''} {place['owner']} tagged {place['title']}"
            else:
                text = f"You can now open {place['title'] or 'it'}"
            _notify(conn, person, group=f"{NOTIFY_KIND}:join:{place_kind}:{place_id}", title=text, url=place["url"], push=False)
    _save_state(conn, place_kind, place_id, group_id, current, False)


def sweep(conn: sqlite3.Connection, *, group_id: str | None = None) -> int:
    """Look at every group in use (or one): tell people who joined, and owners who left. Returns how many were looked at."""
    where = " WHERE g.group_id = ?" if group_id else ""
    args = (group_id,) if group_id else ()
    places: list[tuple[str, str, str, str, str]] = []
    for tag_id, gid, owner, title in _rows(
        conn, f"SELECT g.tag_id, g.group_id, ut.owner_username, g.title FROM user_tag_groups g JOIN user_tags ut ON ut.id = g.tag_id{where}", args
    ):
        places.append(("tag", str(tag_id), str(gid), str(owner or ""), str(title or "")))
    for kind, item_id, gid, by, title in _rows(
        conn, f"SELECT g.kind, g.item_id, g.group_id, g.created_by, g.title FROM collab_people_groups g{where}", args
    ):
        places.append((str(kind), str(item_id), str(gid), str(by or ""), str(title or "")))
    for place_kind, place_id, gid, anchor, title in places:
        try:
            _check_one(conn, place_kind, place_id, gid, anchor, title)
        except Exception:
            logger.warning("tags.groups: checking %s on %s %s failed", gid, place_kind, place_id, exc_info=True)
    return len(places)


def chat_changed(conn: sqlite3.Connection, conversation_id: str) -> None:
    """Someone joined, accepted, left or was removed from a group chat: forget what was remembered and tell people now."""
    forget()
    try:
        sweep(conn, group_id=f"chat:{conversation_id}")
    except Exception:
        logger.debug("tags.groups: sweep after a chat change failed", exc_info=True)


def run_sweep() -> None:
    """Job ``tags.groups.sweep``: :func:`sweep` on its own connection."""
    from aird.plugins.collab.schema import collab_conn

    conn = collab_conn()
    if conn is None:
        return
    try:
        _ensure(conn)
        sweep(conn)
    finally:
        conn.close()
