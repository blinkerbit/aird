"""@mentions in lists, polls and mail: notify people who are newly mentioned, take it back when undone.

:func:`on_text` compares a text before and after an edit. Everyone newly
named (``@person``, or in an ``@@group``) who may open the place gets one
``mention`` notification ("Ravi mentioned you in Groceries", with the text as
its body, references shown by their titles), unless they wrote it. Each is
logged in ``ref_mention_log``; a name removed again within
:data:`TAKE_BACK_S` seconds takes back that person's unread notification, and
:func:`on_removed` takes back every one for a deleted place.

Contacts who aren't on Aird are never notified; the same person named twice,
or named and in a named group, is notified once. Drafts must not call this
until they are sent.

End-to-end (flag ``e2ee``): sealed text is never parsed. The browser sends who
is named (``mentions``: usernames, and ``@@group`` names), and the people
already told for the place (``ref_mention_log``) stand for the text before,
unless ``before_mentions`` is given too. A sealed title or excerpt is never
put in a notification: the title says "in a list", and the browser's sealed
push (``push``, docs/e2ee-format.md §8) carries the real words.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from typing import Any

from aird.next import flags
from aird.next.refs import e2ee, kinds, people, registry, sealed, tokens
from aird.next.refs.schema import now_ms, ready

logger = logging.getLogger(__name__)

TAKE_BACK_S = 60
KIND = "mention"
#: Kept this long, so deleting a place can still take back what it sent.
LOG_DAYS = 30


def group_key(place_kind: str, place_id: str) -> str:
    return f"mention:{place_kind}:{place_id}"


def named(conn: Any, text: str, author: str | None = None) -> set[str]:
    """Everyone *text* names: ``@person`` tokens that are Aird accounts, and the members of ``@@group`` tokens.

    Sealed text names nobody (it is never parsed; see :func:`named_in_list`).
    """
    if sealed.has_sealed(text):
        return set()
    found = tokens.unique(tokens.find(text or ""))
    direct = [name for kind, name in found if kind == kinds.PERSON]
    group_names = [name for kind, name in found if kind == kinds.GROUP]
    return _accounts(conn, direct, group_names, author)


def named_in_list(conn: Any, raw: Any, author: str | None = None) -> set[str]:
    """Everyone an explicit ``mentions`` list from the browser names: usernames, and ``@@name`` groups."""
    if not isinstance(raw, list):
        return set()
    group_names: list[str] = []
    plain: list[Any] = []
    for value in raw[:400]:
        if isinstance(value, str) and value.strip().startswith("@@"):
            name = value.strip()[2:]
            if kinds.SHORT_RE.fullmatch(name):
                group_names.append(name)
        else:
            plain.append(value)
    return _accounts(conn, e2ee.usernames(plain) or [], group_names, author)


def _accounts(conn: Any, direct: list[str], group_names: list[str], author: str | None) -> set[str]:
    groups: list[str] = []
    for name in group_names:
        entry = registry.lookup(conn, kinds.GROUP, name)
        if entry is not None:
            groups.append(str(entry["target_id"]))
    accounts: set[str] = set()
    for name in direct:
        found_user = people.user(conn, name)
        if found_user is not None and found_user["active"]:
            accounts.add(found_user["username"])
    return accounts | people.expand(conn.conn if hasattr(conn, "conn") else conn, [], groups, author)


def on_text(
    conn: Any,
    *,
    author: str,
    place_kind: str,
    place_id: str,
    place_title: str = "",
    url: str = "",
    before: str = "",
    after: str = "",
    may_view: Callable[[str], bool] | None = None,
    excerpt: str = "",
    kind_title: str = "",
    mentions: Any = None,
    before_mentions: Any = None,
    push: Any = None,
) -> list[str]:
    """Notify the people newly mentioned in *after*; take back mentions removed within a minute.

    *may_view(username)* says who may open the place (nobody else is told).
    *kind_title* names the place when it has no title ("a list"). *excerpt*
    is the notification's body, usually the line or question; its references
    are shown by their titles for each person. Returns who was notified.

    *mentions* (the browser's list for sealed text, see the module docstring)
    replaces parsing *after*; *before_mentions* replaces parsing *before*
    (without it, the people already told here count as named before). *push*
    is the browser's sealed push for the notification, stored with it.
    """
    from aird.next.notifications import store
    from aird.next.refs.resolve import plain_text

    rows = ready(conn)
    place_id = str(place_id)
    group = group_key(place_kind, place_id)
    if mentions is None and sealed.has_sealed(after):
        # Sealed text and no list from the browser: nothing is known, so nothing changes
        # (no one is told, and no one's notification is taken back).
        return []
    if mentions is not None:
        has = named_in_list(rows, mentions, author)
        if before_mentions is not None:
            had = named_in_list(rows, before_mentions, author)
        else:
            had = told_here(rows, place_kind, place_id) | named(rows, before, author)
    else:
        had = named(rows, before, author) if before_mentions is None else named_in_list(rows, before_mentions, author)
        has = named(rows, after, author)
    now = now_ms()
    for username in sorted(had - has):
        logged = rows.execute(
            "SELECT at, notif_group FROM ref_mention_log WHERE place_kind = ? AND place_id = ? AND username = ?",
            (place_kind, place_id, username),
        ).fetchone()
        if logged is not None and now - int(logged["at"]) <= TAKE_BACK_S * 1000:
            store.take_back(rows, username, str(logged["notif_group"]), kind=KIND)
            rows.execute(
                "DELETE FROM ref_mention_log WHERE place_kind = ? AND place_id = ? AND username = ?",
                (place_kind, place_id, username),
            )
            rows.commit()
    if not flags.enabled("references"):
        return []
    told: list[str] = []
    fresh = sorted(has - had - {author})
    if not fresh:
        return told
    who = people.name_of(rows, author) if author else ""
    where = (place_title if not sealed.is_sealed(place_title) else "") or kind_title or "Aird"
    title = f"{who} mentioned you in {where}" if who else f"You were mentioned in {where}"
    sealed_push = e2ee.checked_push(push)
    if sealed.has_sealed(excerpt):
        excerpt = ""  # the sealed push carries it
    for username in fresh:
        try:
            allowed = may_view(username) if may_view is not None else True
        except Exception:  # noqa: BLE001 - when in doubt, don't tell
            allowed = False
        if not allowed:
            continue
        body = plain_text(rows, username, excerpt)[:1024] if excerpt else ""
        extra: dict[str, Any] = {"sealed": sealed_push} if sealed_push is not None else {}
        item = store.put(rows, username, kind=KIND, group=group, title=title, body=body, url=url,
                         actors=[author] if author else [], many="{n} mentions", push=True, **extra)
        if item is None:
            continue
        rows.execute(
            "INSERT INTO ref_mention_log (place_kind, place_id, username, notif_group, at) VALUES (?,?,?,?,?) "
            "ON CONFLICT(place_kind, place_id, username) DO UPDATE SET notif_group = excluded.notif_group, at = excluded.at",
            (place_kind, place_id, username, group, now),
        )
        rows.commit()
        told.append(username)
    return told


def told_here(conn: Any, place_kind: str, place_id: str) -> set[str]:
    """Who was told of a mention in this place (and not taken back): named before, for sealed text."""
    rows = ready(conn)
    return {
        str(r[0])
        for r in rows.execute(
            "SELECT username FROM ref_mention_log WHERE place_kind = ? AND place_id = ?", (place_kind, str(place_id))
        ).fetchall()
    }


def on_removed(conn: Any, place_kind: str, place_id: str) -> int:
    """The place was deleted: take back every unread mention it sent, and drop its references and shares.

    Returns how many people had a mention logged.
    """
    from aird.next.notifications import store
    from aird.next.refs import uses

    rows = ready(conn)
    place_id = str(place_id)
    logged = rows.execute(
        "SELECT username, notif_group FROM ref_mention_log WHERE place_kind = ? AND place_id = ?", (place_kind, place_id)
    ).fetchall()
    for row in logged:
        store.take_back(rows, str(row["username"]), str(row["notif_group"]), kind=KIND)
    rows.execute("DELETE FROM ref_mention_log WHERE place_kind = ? AND place_id = ?", (place_kind, place_id))
    rows.commit()
    uses.place_removed(rows, place_kind, place_id)
    return len(logged)


def prune(conn: Any) -> None:
    rows = ready(conn)
    rows.execute("DELETE FROM ref_mention_log WHERE at < ?", (now_ms() - LOG_DAYS * 86400 * 1000,))
    rows.commit()
