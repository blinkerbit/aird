"""Insert collaboration card messages into chat.

In an end-to-end chat (``aird.plugins.chat.e2ee``, flag ``e2ee`` on) a card keeps
only the item (kind and id) and its live counts; the title and snapshot words
travel inside the sealed message (``card`` in docs/e2ee-format.md §6.2), sent
by the device as ``e2e``. A card the server makes on its own there keeps a
title only when it is already sealed in the item's own space (an end-to-end
meeting's, with ``snapshot.space`` = ``<kind>:<id>``, docs/build-notes/e2ee-built-G.md);
otherwise it has none, and members' devices show "A list", "A poll" or
"Meeting".
"""

from __future__ import annotations

from typing import Any

from aird.plugins.chat import db as chat_db
from aird.plugins.chat import e2ee as chat_e2ee
from aird.plugins.chat.notify import dispatch_message


def card_metadata(kind: str, artifact_id: str, *, title: str = "", snapshot: dict | None = None) -> dict:
    meta: dict[str, Any] = {
        "card": {
            "kind": kind,
            "id": artifact_id,
            "title": title,
            "snapshot": snapshot or {},
        }
    }
    return meta


def counts_only(snapshot: dict | None) -> dict:
    """The live counts a card in an end-to-end chat may keep (numbers only, e.g. ``{done, total}``)."""
    out: dict[str, Any] = {}
    for key, value in (snapshot or {}).items():
        if isinstance(value, bool) or isinstance(value, (int, float)):
            out[str(key)] = value
    return out


def e2e_card(kind: str, artifact_id: str, title: str, snapshot: dict | None) -> tuple[str, dict]:
    """(title, snapshot) a server-made card keeps in an end-to-end chat: counts, and a title sealed in the item's own space."""
    kept = counts_only(snapshot)
    space = (snapshot or {}).get("space")
    own = space == f"{kind}:{artifact_id}"
    if own:
        kept["space"] = space
    return (title if own and chat_e2ee.is_sealed(title) else ""), kept


def share_card_to_conversation(
    conn,
    *,
    username: str,
    user_id: int | None,
    conversation_id: str,
    kind: str,
    artifact_id: str,
    title: str,
    snapshot: dict | None = None,
    reply_to_id: str | None = None,
    collab=None,
    e2e: dict | None = None,
    push: dict | None = None,
) -> dict:
    """Post a card for *kind*/*artifact_id*; *e2e* (a version 2 meta) and *push* come from the device in end-to-end chats."""
    if collab is not None:
        from aird.plugins.collab.live import pin_for_chat

        pin_for_chat(
            collab,
            conversation_id=conversation_id,
            kind=kind,
            artifact_id=artifact_id,
            username=username,
        )
    if chat_e2ee.is_e2e(conn, conversation_id):
        kept_title, kept = e2e_card(kind, artifact_id, title, snapshot)
        metadata = card_metadata(kind, artifact_id, title=kept_title, snapshot=kept)
        if e2e is not None:
            metadata["e2e"] = e2e
    else:
        metadata = card_metadata(kind, artifact_id, title=title, snapshot=snapshot)
    msg = chat_db.insert_message(
        conn,
        username=username,
        conversation_id=conversation_id,
        msg_type="card",
        body="",
        metadata=metadata,
        reply_to_id=reply_to_id,
    )
    dispatch_message(msg, sender_id=user_id, sender_username=username, push=push)
    return msg


def parse_card_ref(metadata: dict | None) -> dict | None:
    if not isinstance(metadata, dict):
        return None
    card = metadata.get("card")
    if not isinstance(card, dict):
        return None
    kind = str(card.get("kind") or "").strip()
    aid = str(card.get("id") or "").strip()
    if not kind or not aid:
        return None
    return card
