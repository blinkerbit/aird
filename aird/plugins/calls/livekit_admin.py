"""LiveKit's room API (Twirp over HTTP): list rooms and people, remove someone, close a room.

Blocking (urllib); callers run it off the IO loop. It talks to ``LIVEKIT_API_URL``
when set, otherwise to ``LIVEKIT_URL`` with ws/wss turned into http/https (for a
LiveKit behind a path such as /livekit, the proxy must strip that prefix).
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
import urllib.error
import urllib.request

from aird.plugins.calls.config import livekit_api_key, livekit_api_secret, livekit_url
from aird.plugins.calls.token import _b64url

_TIMEOUT_S = 6.0


class LiveKitError(RuntimeError):
    """The room API could not be used."""


def api_base() -> str:
    explicit = (os.environ.get("LIVEKIT_API_URL") or "").strip().rstrip("/")
    if explicit:
        return explicit
    url = livekit_url()
    if url.startswith("wss://"):
        return "https://" + url[len("wss://"):]
    if url.startswith("ws://"):
        return "http://" + url[len("ws://"):]
    return url


def admin_token(room: str = "", ttl_s: int = 300) -> str:
    """A short JWT for the room API: list rooms, and run *room* (or any room when empty).

    LiveKit asks for ``roomList`` to list rooms, ``roomAdmin`` to list or remove
    people, and ``roomCreate`` to delete a room.
    """
    now = int(time.time())
    video: dict = {"roomList": True, "roomAdmin": True, "roomCreate": True}
    if room:
        video["room"] = room
    payload = {"iss": livekit_api_key(), "sub": "aird-server", "nbf": now - 5, "exp": now + ttl_s, "video": video}
    header = {"alg": "HS256", "typ": "JWT"}
    parts = [
        _b64url(json.dumps(header, separators=(",", ":")).encode()),
        _b64url(json.dumps(payload, separators=(",", ":")).encode()),
    ]
    sig = hmac.new(livekit_api_secret().encode(), f"{parts[0]}.{parts[1]}".encode(), hashlib.sha256).digest()
    return ".".join([*parts, _b64url(sig)])


def _call(method: str, body: dict, room: str = "") -> dict:
    base = api_base()
    if not base or not livekit_api_key() or not livekit_api_secret():
        raise LiveKitError("LiveKit is not configured")
    request = urllib.request.Request(
        f"{base}/twirp/livekit.RoomService/{method}",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Authorization": f"Bearer {admin_token(room)}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as reply:  # noqa: S310 (our own server)
            raw = reply.read()
    except urllib.error.HTTPError as exc:
        if exc.code == 404 and method in ("DeleteRoom", "RemoveParticipant", "ListParticipants"):
            return {"not_found": True}
        raise LiveKitError(f"{method} answered {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise LiveKitError(f"{method} failed: {exc}") from exc
    try:
        data = json.loads(raw or b"{}")
    except json.JSONDecodeError as exc:
        raise LiveKitError(f"{method} sent an unreadable reply") from exc
    return data if isinstance(data, dict) else {}


def _int(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


def list_rooms() -> list[dict]:
    """``[{name, created (unix seconds), people}]`` for every open room."""
    rooms = _call("ListRooms", {}).get("rooms") or []
    out = []
    for room in rooms:
        if not isinstance(room, dict) or not room.get("name"):
            continue
        out.append({
            "name": str(room["name"]),
            "created": _int(room.get("creation_time", room.get("creationTime"))),
            "people": _int(room.get("num_participants", room.get("numParticipants"))),
        })
    return out


_HUMAN_KINDS = {None, 0, "0", "STANDARD", "standard", ""}


def list_people(room: str) -> list[dict]:
    """The people (not recorders or agents) in *room*: ``[{identity, username, joined}]``."""
    reply = _call("ListParticipants", {"room": room}, room)
    out = []
    for person in reply.get("participants") or []:
        if not isinstance(person, dict):
            continue
        if person.get("kind") not in _HUMAN_KINDS:
            continue
        if str(person.get("state")) in ("DISCONNECTED", "3"):
            continue
        identity = str(person.get("identity") or "")
        if not identity:
            continue
        out.append({
            "identity": identity,
            "username": identity.split(":", 1)[0],
            "joined": _int(person.get("joined_at", person.get("joinedAt"))),
        })
    return out


def delete_room(room: str) -> bool:
    """Close *room* for everyone. True when it existed."""
    return not _call("DeleteRoom", {"room": room}, room).get("not_found")


def remove_person(room: str, identity: str) -> bool:
    return not _call("RemoveParticipant", {"room": room, "identity": identity}, room).get("not_found")
