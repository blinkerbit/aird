"""Live updates for the new web app, carried on ``/ws/chat``.

Packages describe the topics they serve with :class:`TopicArea` (returned from
their ``live_areas()``) and publish with :func:`publish_state`,
:func:`publish_presence` and :func:`notify`. Messages follow ``LiveState``,
``LivePresence`` and ``Notify`` in ``aird/next/contracts/wire.schema.json``.

A topic is ``<area>`` or ``<area>:<scope>``, for example ``mail:<accountId>``.
A socket only receives messages for topics it subscribed to and was allowed by
:func:`accept_topics`; old clients never subscribe, so they never see these
messages. The ``/ws/chat`` integration (foundation) installs the transport with
:func:`set_transport`; until then publishing does nothing and returns False.

Web push is separate: send it with ``aird.notifications.engine.deliver`` and a
``PushPayloadV2`` body, and only for things worth waking a phone for.
"""

from __future__ import annotations

import logging
import re
import sqlite3
import time
import uuid
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from aird.next import flags

if TYPE_CHECKING:
    from aird.next.core.push import Button

logger = logging.getLogger(__name__)

TOPIC_RE = re.compile(r"^[a-z][a-z0-9_]*(:[A-Za-z0-9_.@:-]{1,200})?$")
NOTIFY_KIND_RE = re.compile(r"^[a-z]+(\.[a-z_]+)+$")
PRESENCE_STATES = frozenset({"viewing", "replying", "idle"})
MAX_TOPICS = 64

Transport = Callable[[str, dict[str, Any]], None]


@dataclass(frozen=True)
class TopicArea:
    """Topics ``<name>`` and ``<name>:<scope>`` served by one package."""

    name: str
    #: (username, scope or None) -> whether this person may follow the topic.
    authorize: Callable[[str, str | None], bool]
    #: Feature flag that must be on.
    flag: str | None = None
    #: Plugin id the person must be allowed (aird.plugins.access).
    plugin: str | None = None
    #: Called with (username, scopes followed in this area) after a subscription
    #: is accepted. Runs on the worker that holds the socket, not worker 0.
    on_subscribe: Callable[[str, frozenset[str]], None] | None = None


_areas: dict[str, TopicArea] = {}
_transport: Transport | None = None


def register_area(area: TopicArea) -> None:
    if not re.fullmatch(r"[a-z][a-z0-9_]*", area.name):
        raise ValueError(f"bad topic area name {area.name!r}")
    existing = _areas.get(area.name)
    if existing is not None and existing != area:
        raise ValueError(f"topic area {area.name!r} is already registered")
    _areas[area.name] = area


def areas() -> dict[str, TopicArea]:
    return dict(_areas)


def set_transport(transport: Transport | None) -> None:
    """Install how messages reach a person's sockets on every worker."""
    global _transport
    _transport = transport


def split_topic(topic: str) -> tuple[str, str | None]:
    area, _, scope = topic.partition(":")
    return area, scope or None


def accept_topics(
    username: str,
    topics: Iterable[Any],
    conn: sqlite3.Connection | None = None,
) -> list[str]:
    """The topics, in order and without repeats, that *username* may follow.

    Malformed topics, unknown areas, areas whose flag is off, plugins the person
    may not use, and topics the area refuses are dropped silently.
    """
    accepted: list[str] = []
    for topic in list(topics)[:MAX_TOPICS]:
        if not isinstance(topic, str) or not TOPIC_RE.match(topic) or topic in accepted:
            continue
        name, scope = split_topic(topic)
        area = _areas.get(name)
        if area is None or (area.flag and not flags.enabled(area.flag)):
            continue
        if area.plugin and not _plugin_allowed(area.plugin, username, conn):
            continue
        try:
            allowed = bool(area.authorize(username, scope))
        except Exception:
            logger.exception("live area %s: authorize failed", name)
            allowed = False
        if allowed:
            accepted.append(topic)
    scopes: dict[str, set[str]] = {}
    for topic in accepted:
        name, scope = split_topic(topic)
        scopes.setdefault(name, set()).add(scope or "")
    for name, followed in scopes.items():
        callback = _areas[name].on_subscribe
        if callback is None:
            continue
        try:
            callback(username, frozenset(followed))
        except Exception:
            logger.exception("live area %s: on_subscribe failed", name)
    return accepted


def _plugin_allowed(plugin_id: str, username: str, conn: sqlite3.Connection | None) -> bool:
    from aird.plugins.access import user_may_use_plugin

    if conn is None:
        import aird.constants as constants

        conn = getattr(constants, "DB_CONN", None)
    return user_may_use_plugin(plugin_id, username, conn)


def _now_ms() -> int:
    return int(time.time() * 1000)


def _send(username: str, payload: dict[str, Any]) -> bool:
    transport = _transport
    if transport is None or not username:
        return False
    try:
        transport(username, payload)
        return True
    except Exception:
        logger.warning("live message to %s failed", username, exc_info=True)
        return False


def _check_topic(topic: str) -> None:
    if not TOPIC_RE.match(topic):
        raise ValueError(f"bad live topic {topic!r}")


def publish_state(
    username: str,
    topic: str,
    changed: Mapping[str, str],
    *,
    account_id: str | None = None,
) -> bool:
    """Tell *username*'s sockets following *topic* that these object types changed."""
    _check_topic(topic)
    payload: dict[str, Any] = {
        "type": "live_state",
        "topic": topic,
        "changed": {str(k): str(v) for k, v in changed.items()},
        "at": _now_ms(),
    }
    if account_id:
        payload["accountId"] = account_id
    return _send(username, payload)


def publish_presence(
    username: str,
    topic: str,
    *,
    user: Mapping[str, str],
    state: str,
    ref: Mapping[str, str] | None = None,
) -> bool:
    """Tell *username* what someone else (``user``, a PersonRef) is doing on an item."""
    _check_topic(topic)
    if state not in PRESENCE_STATES:
        raise ValueError(f"bad presence state {state!r}")
    payload: dict[str, Any] = {
        "type": "live_presence",
        "topic": topic,
        "user": dict(user),
        "state": state,
        "at": _now_ms(),
    }
    if ref:
        payload["ref"] = dict(ref)
    return _send(username, payload)


def notify(
    username: str,
    *,
    kind: str,
    title: str,
    body: str | None = None,
    url: str | None = None,
    tag: str | None = None,
    entity: Mapping[str, str] | None = None,
    notify_id: str | None = None,
    push: bool = False,
    buttons: Sequence[Button] = (),
    badge: int | None = None,
    push_ttl: int = 86400,
) -> str:
    """Show a notification in *username*'s open new-UI tabs. Returns its id.

    With *push*, also queue a web push with the same id to their devices; an
    open tab that shows it tells its service worker, so that device does not
    show it twice. *buttons* (at most two) appear on the pushed notification;
    see aird.next.core.push.PushActionHandler for their endpoint.
    """
    if not NOTIFY_KIND_RE.match(kind):
        raise ValueError(f"bad notify kind {kind!r}")
    if url is not None and (not url.startswith("/") or url.startswith("//")):
        raise ValueError("notify url must be a path on this site")
    nid = notify_id or uuid.uuid4().hex
    payload: dict[str, Any] = {
        "type": "notify",
        "notifyId": nid,
        "kind": kind,
        "title": title[:256],
        "at": _now_ms(),
    }
    if body:
        payload["body"] = body[:1024]
    if url:
        payload["url"] = url
    if tag:
        payload["tag"] = tag
    if entity:
        payload["entity"] = dict(entity)
    _send(username, payload)
    if push:
        from aird.next.core.push import queue_push

        queue_push(
            username,
            notify_id=nid,
            kind=kind,
            title=title,
            url=url,
            body=body,
            tag=tag,
            badge=badge,
            buttons=buttons,
            push_ttl=push_ttl,
        )
    return nid
