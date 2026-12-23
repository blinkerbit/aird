"""Tell chat members when a shared poll, list, or meeting changes."""

from __future__ import annotations

import logging
import sqlite3
import threading
from urllib.parse import quote

logger = logging.getLogger(__name__)

# Set while a section's changed_elsewhere() runs: if it writes and so calls
# notify_changed() again, that call must not go back into it.
_telling = threading.local()

#: The new app's sections that hear about changes made by old code (old pages,
#: chat cards, reminders): kind -> module whose ``changed_elsewhere(conn,
#: artifact_id)`` publishes that section's live topics.
NEXT_LIVE = {
    "list": "aird.next.lists.live",
    "poll": "aird.next.polls.live",
}


def notify_changed(conn: sqlite3.Connection, kind: str, artifact_id: str, *, new_topics: bool = True) -> None:
    """Tell everyone who could be looking that a poll, list or meeting changed.

    Sends the ``collab_update`` frame (old pages, chat cards) and, unless the
    caller already published them (``new_topics=False``, the new app's own
    writes), the new app's live topics through :data:`NEXT_LIVE`.
    """
    try:
        _fanout(conn, kind, artifact_id)
    except Exception:
        logger.debug("collab fanout failed", exc_info=True)
    if new_topics:
        _tell_new_app(conn, kind, artifact_id)
    if str(kind or "").strip().lower() == "list" and artifact_id:
        try:
            from aird.plugins.collab import list_activity

            list_activity.after_change(conn, str(artifact_id).strip())
        except Exception:
            logger.debug("collab: list unread update failed", exc_info=True)


def _tell_new_app(conn: sqlite3.Connection, kind: str, artifact_id: str) -> None:
    module = NEXT_LIVE.get(str(kind or "").strip().lower())
    artifact_id = str(artifact_id or "").strip()
    if not module or not artifact_id:
        return
    if getattr(_telling, "active", False):
        return
    _telling.active = True
    try:
        from aird.next.hooks import optional

        changed = optional(module, "changed_elsewhere")
        if changed is not None:
            changed(conn, artifact_id)
    except Exception:
        logger.debug("collab: live topics for %s %s failed", kind, artifact_id, exc_info=True)
    finally:
        _telling.active = False


_TABLE = {
    "poll": ("polls", "poll_participants", "poll_id", "question", "/polls"),
    "list": ("collab_lists", "list_participants", "list_id", "title", "/lists"),
    "meet": ("meets", "meet_participants", "meet_id", "title", "/meet"),
}


def audience_names(conn: sqlite3.Connection, kind: str, artifact_id: str) -> set[str]:
    """Organizer, explicit participants, chat members, and tag members."""
    spec = _TABLE.get(str(kind or "").strip().lower())
    artifact_id = str(artifact_id or "").strip()
    if not spec or not artifact_id:
        return set()
    table, part, col, _title, _url = spec
    try:
        row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (artifact_id,)).fetchone()
    except sqlite3.Error:
        return set()
    if not row:
        return set()
    names = {str(row["organizer"] or "").strip()}
    try:
        for person in conn.execute(
            f"SELECT username FROM {part} WHERE {col} = ?", (artifact_id,)
        ).fetchall():
            name = str(person[0] or "").strip()
            if name:
                names.add(name)
    except sqlite3.Error:
        pass
    if str(kind or "").strip().lower() == "list":
        try:
            for person in conn.execute(
                "SELECT username FROM list_item_members WHERE list_id = ?",
                (artifact_id,),
            ).fetchall():
                name = str(person[0] or "").strip()
                if name:
                    names.add(name)
        except sqlite3.Error:
            pass
    try:
        refs = conn.execute(
            "SELECT conversation_id, created_by FROM collab_conv_refs WHERE kind = ? AND artifact_id = ?",
            (kind, artifact_id),
        ).fetchall()
    except sqlite3.Error:
        refs = []
    from aird.plugins.chat import db as chat_db

    for ref in refs:
        cid = str(ref["conversation_id"] or "")
        actor = str(ref["created_by"] or "")
        if not cid or not actor:
            continue
        try:
            for member in chat_db.members_of(actor, cid):
                name = str(member.get("username") or "").strip()
                if name:
                    names.add(name)
        except Exception:
            continue
    try:
        # People on the organizer's tags linked here, directly or through a group, and the
        # members of groups on the item's people (aird.next.tags.groups): alerts follow live membership.
        from aird.next.tags import groups as tag_groups

        tagged = conn.execute(
            """
            SELECT DISTINCT ut.id
            FROM user_tags ut
            JOIN user_tag_links l ON l.tag_id = ut.id
            WHERE ut.owner_username = ?
              AND l.kind = ?
              AND l.resource_key = ?
              AND ut.access != 'none'
            """,
            (str(row["organizer"] or ""), kind, artifact_id),
        ).fetchall()
        for (tag_id,) in tagged:
            names.update(tag_groups.tag_members(conn, int(tag_id)))
        for group in tag_groups.people_groups(conn, kind, artifact_id, ""):
            if group.get("state") == "ok":
                names.update(tag_groups.members(conn, str(group["id"])))
    except sqlite3.Error:
        pass
    names.discard("")
    visible = set()
    for name in names:
        if _viewer_may_see(conn, kind, row, name):
            visible.add(name)
    return visible


def notify_event(
    conn: sqlite3.Connection,
    *,
    kind: str,
    artifact_id: str,
    actor: str,
    preview: str,
    recipients: set[str] | None = None,
    item_id: str = "",
) -> None:
    try:
        _notify_event(
            conn,
            kind=kind,
            artifact_id=artifact_id,
            actor=actor,
            preview=preview,
            recipients=recipients,
            item_id=item_id,
        )
    except Exception:
        logger.debug("collab notify failed", exc_info=True)


def _feed_kind(kind: str, actor: str, preview: str) -> str | None:
    """The Notifications kind of a collab event, or None if it isn't kept there."""
    if kind == "list":
        return None if actor else "list.reminder"
    if kind == "meet":
        return "meet.started"
    if kind == "poll":
        if preview == "Voted":
            return "poll.votes"
        if preview == "Shared with you":
            return "poll.shared"
    return None


def _place(conn: sqlite3.Connection, kind: str, artifact_id: str) -> tuple[str, str, str]:
    spec = _TABLE.get(kind)
    if not spec:
        return "Aird", "/chat", ""
    table, _part, _col, title_col, url = spec
    row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (artifact_id,)).fetchone()
    title = str(row[title_col] or kind) if row else kind
    if kind in ("poll", "list") and row is not None:
        # Opens that poll or list (/polls?id=, /lists?id=), not the overview.
        url = f"{url}?id={quote(str(artifact_id), safe='')}"
    if kind == "meet" and row is not None:
        slug = str(row["slug"] or "") if "slug" in row.keys() else ""
        if slug:
            url = f"/meet/{slug}"
    conv = ""
    try:
        ref = conn.execute(
            """SELECT conversation_id FROM collab_conv_refs
               WHERE kind = ? AND artifact_id = ?
               ORDER BY created_at DESC LIMIT 1""",
            (kind, artifact_id),
        ).fetchone()
        if ref:
            conv = str(ref[0] or "")
    except sqlite3.Error:
        conv = ""
    return title, url, conv


def _notify_event(
    conn: sqlite3.Connection,
    *,
    kind: str,
    artifact_id: str,
    actor: str,
    preview: str,
    recipients: set[str] | None,
    item_id: str = "",
) -> None:
    kind = str(kind or "").strip().lower()
    artifact_id = str(artifact_id or "").strip()
    actor = str(actor or "").strip()
    if not kind or not artifact_id or not preview:
        return
    feed_kind = _feed_kind(kind, actor, preview)
    if kind == "list" and actor and feed_kind is None:
        # Item edits: list_activity's alerts tell people after a pause, with the net change.
        return
    names = set(recipients) if recipients is not None else audience_names(conn, kind, artifact_id)
    names = {n.strip() for n in names if n and n.strip() and n.strip().lower() != actor.lower()}
    if not names:
        return
    title, url, conv = _place(conn, kind, artifact_id)
    text = preview if title.lower() in preview.lower() else f"{preview} · {title}"
    from aird.notifications.engine import deliver
    from aird.plugins.chat import db as chat_db

    socket_payload = {
        "type": "chat_notify",
        "kind": "collab",
        "conversation_id": conv,
        "sender": actor or title,
        "preview": text,
        "title": title,
        "url": url,
        "collab_kind": kind,
        "collab_id": artifact_id,
    }
    # The line a list reminder is about, so apps can open on it.
    item_id = str(item_id or "").strip()
    if item_id:
        socket_payload["collab_item_id"] = item_id

    from aird.next.notifications import store as feed

    group = f"{kind}:{artifact_id}"
    for name in names:
        uid = chat_db.resolve_user_id(conn, name)
        if not uid:
            continue
        push = True
        if feed_kind:
            how = feed.mode(conn, name, feed_kind)
            if how == "off":
                continue
            push = how == "push" and group not in feed.muted_groups(conn, name) and not feed.quiet_now(conn, name)
            # put() never raises: a feed problem must not stop the push.
            feed.put(
                conn,
                name,
                kind=feed_kind,
                group=f"{group}:remind:{item_id}" if feed_kind == "list.reminder" else group,
                title=title,
                body="1 new vote" if feed_kind == "poll.votes" else preview,
                url=url,
                actors=[actor] if actor else [],
                many="{n} new votes" if feed_kind == "poll.votes" else "",
            )
        deliver(
            username=name,
            user_id=int(uid),
            kind="collab",
            push=push,
            socket_payload=dict(socket_payload),
            push_payload={
                "title": title,
                "body": text,
                "sender": actor or title,
                "preview": text,
                "conversation_id": conv,
                "url": url,
                "tag": f"aird-{kind}-{artifact_id}",
                "kind": "collab",
            },
        )


def pin_for_chat(
    conn: sqlite3.Connection,
    *,
    conversation_id: str,
    kind: str,
    artifact_id: str,
    username: str,
) -> None:
    try:
        from aird.plugins.chat import db as chat_db
        from aird.plugins.collab.refs import link_ref

        members: list[str] = []
        try:
            members = [
                m.get("username")
                for m in chat_db.members_of(username, conversation_id)
                if m.get("username")
            ]
        except Exception:
            members = []
        link_ref(
            conn,
            conversation_id=conversation_id,
            kind=kind,
            username=username,
            artifact_id=artifact_id,
            member_names=members,
        )
    except Exception:
        logger.debug("collab pin failed", exc_info=True)
    notify_changed(conn, kind, artifact_id)


def _viewer_may_see(conn, kind: str, row, username: str) -> bool:
    try:
        if kind == "list":
            from aird.plugins.collab import lists_db

            return bool(lists_db._user_may_view(conn, row, username))
        if kind == "poll":
            from aird.plugins.collab import polls_db

            return bool(polls_db._user_may_view(conn, row, username))
        if kind == "meet":
            from aird.plugins.collab import meet_db

            return bool(meet_db._user_may_view(conn, row, username))
    except Exception:
        return False
    return False


def _can_view(conn: sqlite3.Connection, kind: str, artifact_id: str, username: str) -> bool:
    if kind != "list":
        return False
    try:
        from aird.plugins.collab import lists_db

        row = conn.execute("SELECT * FROM collab_lists WHERE id = ?", (artifact_id,)).fetchone()
    except sqlite3.Error:
        return False
    if row is None:
        return False
    try:
        return bool(lists_db._user_may_view(conn, row, username))
    except Exception:
        return False


def _fanout(conn: sqlite3.Connection, kind: str, artifact_id: str) -> None:
    """Push a live refresh to everyone who can be looking at this list, poll, or meeting."""
    kind = str(kind or "").strip().lower()
    artifact_id = str(artifact_id or "").strip()
    spec = _TABLE.get(kind)
    if not spec or not artifact_id:
        return
    table = spec[0]
    try:
        row = conn.execute(f"SELECT * FROM {table} WHERE id = ?", (artifact_id,)).fetchone()
    except sqlite3.Error:
        return
    if not row:
        return
    from aird.plugins.collab.acl import VISIBILITY_PUBLIC, normalize_visibility
    from aird.plugins.chat.service import get_chat_hub

    hub = get_chat_hub()
    # Anyone with the list open should see edits immediately.
    # A chat share is not required, and a private list still only reaches people who can view it.
    public = normalize_visibility(row["visibility"]) == VISIBILITY_PUBLIC
    names = {name.casefold() for name in audience_names(conn, kind, artifact_id)}
    named_ids: set[int] = set()
    viewer_ids: set[int] = set()
    for uid in hub.connected_user_ids():
        shown = (hub.username_for(uid) or "").strip()
        if not shown:
            continue
        if shown.casefold() in names:
            named_ids.add(int(uid))
        elif public or _viewer_may_see(conn, kind, row, shown):
            viewer_ids.add(int(uid))
    conversations: list[str] = []
    try:
        refs = conn.execute(
            "SELECT conversation_id FROM collab_conv_refs WHERE kind = ? AND artifact_id = ?",
            (kind, artifact_id),
        ).fetchall()
        conversations = [str(ref[0] or "") for ref in refs if ref[0]]
    except sqlite3.Error:
        conversations = []
    base = {"type": "collab_update", "kind": kind, "id": artifact_id}
    if viewer_ids:
        hub.broadcast_user_ids(list(viewer_ids), base)
    if named_ids:
        hub.broadcast_user_ids(list(named_ids), {**base, "conversation_ids": conversations})
    if kind == "list":
        _tell_line_chats(conn, hub, artifact_id, skip=named_ids | viewer_ids)


def _tell_line_chats(conn: sqlite3.Connection, hub, list_id: str, *, skip: set[int]) -> None:
    """The Planner's line cards: chats showing a line of this list load their refs again (``chat_refs_changed``).

    Only for people the frames above missed (they can't open the list): the
    frame names the chat, not the list, and their refs carry only each line's
    done state (aird.plugins.collab.line_cards).
    """
    from aird.next import planner

    if not planner.on():
        return
    from aird.plugins.collab import line_cards

    chats = line_cards.chats_of_list(conn, list_id)
    if not chats:
        return
    online = {int(uid) for uid in hub.connected_user_ids()} - skip
    if not online:
        return
    from aird.plugins.chat import db as chat_db

    for conversation_id, actor in chats:
        try:
            members = chat_db.member_user_ids(actor, conversation_id)
        except Exception:
            logger.debug("line cards: members of %s unknown", conversation_id, exc_info=True)
            continue
        ids = [int(uid) for uid in members if int(uid) in online]
        if ids:
            hub.broadcast_user_ids(ids, {"type": "chat_refs_changed", "conversation_id": conversation_id})
