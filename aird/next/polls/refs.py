"""References in Polls: what a question points at, who it mentions, and its ``#tags``.

:mod:`aird.next.polls.store` calls :func:`question_saved` when a poll is made
or its question changes:

* the question's references are kept for "Linked from" (only those the
  organizer may open);
* people newly mentioned (``@ravi``, or a group ``@@family``) who may open
  the poll get "Ana mentioned you in Trip dates?" (the question as its body);
  a mention removed within a minute takes the unread notification back.
  Mentioning yourself does nothing, and a mention alone gives no access;
* ``#tags`` typed in the question put the organizer's tag of that name on the
  poll (made when they have none, so it shows in Tags), and typing one away
  takes it off again.

:func:`removed` (a poll deleted) takes back unread mentions and drops its
references, shares and groups.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any
from urllib.parse import quote

from aird.next.refs import kinds as ref_kinds
from aird.next.refs import mentions, places, tokens

logger = logging.getLogger(__name__)

POLL = places.POLL


def poll_url(poll_id: str) -> str:
    return f"/polls?id={quote(str(poll_id), safe='')}"


def tag_names(text: str) -> list[str]:
    return [name for kind, name in tokens.unique(tokens.find(text or "")) if kind == ref_kinds.TAG]


def _own_tag(main: sqlite3.Connection, owner: str, name: str) -> int | None:
    from aird.db import user_tags as user_tags_db

    for tag in user_tags_db.list_tags_for_owner(main, owner):
        if ref_kinds.tag_name(str(tag.get("name") or "")) == name:
            return int(tag["id"])
    return None


def _question_tags(main: sqlite3.Connection | None, owner: str, poll_id: str, before: str, after: str) -> None:
    """The organizer's tags named in the question go on the poll; those typed away come off."""
    if main is None:
        return
    from aird.db import user_tags as user_tags_db

    had, has = tag_names(before), tag_names(after)
    for name in [name for name in has if name not in had]:
        tag_id = _own_tag(main, owner, name)
        if tag_id is None:
            made = user_tags_db.create_tag(main, owner_username=owner, name=name)
            tag_id = int(made["id"]) if made else None
        if tag_id is not None:
            user_tags_db.add_link(main, tag_id, owner_username=owner, kind=user_tags_db.KIND_POLL, resource_key=poll_id)
    for name in [name for name in had if name not in has]:
        tag_id = _own_tag(main, owner, name)
        if tag_id is not None:
            user_tags_db.remove_link(main, tag_id, owner_username=owner, kind=user_tags_db.KIND_POLL, resource_key=poll_id)


def question_saved(ctx: Any, poll_id: str, *, before: str = "", tags: bool = True) -> None:
    """The poll's question was saved by its organizer, ``ctx.username`` (see the module docstring).

    *tags*: put ``#tags`` on the poll (off when the same save set the poll's tags by hand).
    """
    from aird.next.refs import uses

    conn = ctx.conn
    row = conn.execute("SELECT question FROM polls WHERE id = ?", (poll_id,)).fetchone()
    if row is None:
        return
    after = str(row[0] or "")
    from aird.next.refs import sealed as ref_sealed

    if ref_sealed.has_sealed(after):
        # An end-to-end question: its references, mentions and tags come from the
        # device (store._sealed_saved, with tokens= and mentions=); nothing is parsed here.
        return
    try:
        uses.set_uses(conn, place_kind=POLL, place_id=poll_id, place_title=after, author=ctx.username, text_or_tokens=after)
    except Exception:  # noqa: BLE001 - the poll is saved even when its references can't be
        logger.warning("polls.refs: could not keep the references of %s", poll_id, exc_info=True)
    if before == after:
        return
    try:
        if tags:
            _question_tags(ctx.main, ctx.username, poll_id, before, after)
        mentions.on_text(
            conn,
            author=ctx.username,
            place_kind=POLL,
            place_id=poll_id,
            # "Ana mentioned you in a poll", the question (references by their titles) as the body.
            place_title="",
            url=poll_url(poll_id),
            before=before,
            after=after,
            may_view=lambda name: places.may_view(conn, name, POLL, poll_id),
            excerpt=after,
            kind_title="a poll",
        )
    except Exception:  # noqa: BLE001
        logger.warning("polls.refs: mentions in %s failed", poll_id, exc_info=True)


def removed(conn: Any, poll_id: str) -> None:
    """A poll was deleted: take back its unread mentions; its references, shares and groups go."""
    from aird.next.tags import groups as tag_groups

    try:
        mentions.on_removed(conn, POLL, poll_id)
    except Exception:  # noqa: BLE001
        logger.warning("polls.refs: could not take back the mentions of %s", poll_id, exc_info=True)
    tag_groups.forget_item(conn, "poll", poll_id)
    conn.commit()


# --------------------------------------------------------------------------- "Linked from" titles


def _poll_describe(conn: Any, viewer: str, place_id: str, stored: str) -> tuple[str, str]:
    """A poll as a place: its question, references in it shown by their titles."""
    row = places.poll_row(conn, place_id)
    if row is None:
        return stored, ""
    question = str(row["question"] or stored)
    try:
        from aird.next.refs.resolve import plain_text

        question = plain_text(conn, viewer, question)
    except Exception:  # noqa: BLE001
        logger.debug("polls.refs: plain text failed", exc_info=True)
    return question, poll_url(place_id)


def _poll_view(conn: Any, viewer: str, place_id: str, audience: set[str], author: str) -> bool:
    return places.may_view_poll(conn, places.poll_row(conn, place_id), viewer)


places.register_place(POLL, places.Place(_poll_view, _poll_describe))
