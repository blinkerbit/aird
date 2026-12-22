"""Keys tests: a fresh Aird database and homes, a few people, a fake client that makes real signatures.

Nothing here reaches a real person: system mail, Notifications entries and
live frames are recorded instead of sent, and every address is ``@example.test``.
The fake client signs with real Ed25519 and ML-DSA-65 keys (``cryptography``);
X-Wing keys, KEM ciphertexts and sealed bytes are random bytes of the right
size, which is all the server can check.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import sqlite3
import tempfile
from dataclasses import dataclass, field
from typing import Any
from unittest import mock

import tornado.testing
import tornado.web
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import aird.constants as constants
from aird.next import flags
from aird.next.keys import limits, reqsig, schema, wire

XSRF = "0123456789abcdef0123456789abcdef"
#: ana, ben, cleo and dee are on Aird; eve's account is switched off.
PEOPLE = ("ana", "ben", "cleo", "dee", "eve")
FLAGS_ON = {"e2ee"}
NOW = 1766188800000
#: Every fake device made in this process, by id, so the test client can sign as it.
DEVICES: dict[str, "Device"] = {}


def prepare_database(path: str) -> None:
    from aird.db import init_db
    from aird.next.core import settings
    from aird.next.keys import ensure_schema
    from aird.next.notifications import store

    conn = sqlite3.connect(path)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        init_db(conn)
        settings.ensure_schema(conn)
        store.ensure_schema(conn)
        ensure_schema(conn)
        for name in PEOPLE:
            conn.execute(
                "INSERT INTO users (username, password_hash, role, created_at, active) VALUES (?,?,?,?,?)",
                (name, "-", "user", "2026-01-01T00:00:00+00:00", 0 if name == "eve" else 1),
            )
        conn.commit()
    finally:
        conn.close()


class World:
    """Patches for one test: the database, homes, flags and everything that would leave the server."""

    def __init__(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="aird-keys-")
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        self.root = os.path.join(self.tmp, "root")
        os.makedirs(self.root)
        schema.forget_ready()
        prepare_database(self.path)
        self.flags_on = set(FLAGS_ON)
        self.published: list[tuple[str, str, dict[str, str]]] = []
        self.mails: list[dict[str, Any]] = []
        self.notes: list[dict[str, Any]] = []
        #: username -> recovery address (verified); others have none
        self.recovery: dict[str, str] = {name: f"{name}.backup@example.test" for name in PEOPLE}
        self.mail_ok = True
        self._patches: list[Any] = []

    def start(self) -> None:
        def publish(username: str, topic: str, changed: Any, *, account_id: Any = None) -> bool:
            self.published.append((username, topic, dict(changed)))
            return True

        def send_system(recipient: str, subject: str, body: str, **kwargs: Any) -> bool:
            assert recipient.endswith("@example.test"), recipient
            self.mails.append({"to": recipient, "subject": subject, "body": body})
            return self.mail_ok

        def current_state(conn: Any, username: str, directory: Any = None) -> dict[str, Any]:
            email = self.recovery.get(username, "")
            return {"email": email, "verified": bool(email), "linked": False}

        def put(conn: Any, username: str, **fields: Any) -> dict[str, Any]:
            self.notes.append({"username": username, **fields})
            return {"id": "n_test"}

        for patcher in (
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(constants, "ROOT_DIR", self.root),
            mock.patch.object(constants, "MULTI_USER", True),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
            mock.patch("aird.next.live.publish_state", publish),
            mock.patch("aird.mail.send.send_system", send_system),
            mock.patch("aird.core.recovery_email.send_system", send_system),
            mock.patch("aird.core.recovery_email.current_state", current_state),
            mock.patch("aird.next.notifications.store.put", put),
            mock.patch("aird.next.keys.alerts.later", lambda job: job()),
        ):
            patcher.start()
            self._patches.append(patcher)
        limits.LIMITER.clear()
        reqsig.REPLAYS.clear()

    def stop(self) -> None:
        for patcher in reversed(self._patches):
            patcher.stop()
        self._patches.clear()
        limits.LIMITER.clear()
        reqsig.REPLAYS.clear()
        schema.forget_ready()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        return conn

    def events(self, username: str | None = None, kind: str | None = None) -> list[dict[str, str]]:
        return [
            changed for user, topic, changed in self.published
            if topic == "keys" and (username is None or user == username) and (kind is None or changed.get("type") == kind)
        ]


# --------------------------------------------------------------------------- the fake client


def rand(n: int) -> str:
    return wire.b64u(secrets.token_bytes(n))


def wrap_for(enc: str) -> dict[str, Any]:
    """A wrap for X-Wing public key *enc* (random sealed bytes of the right size)."""
    return {"v": 1, "kid": wire.kid(wire.unb64u(enc)), "kem": rand(1120), "iv": rand(12), "w": rand(48)}


def _pq_key() -> Any:
    from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey

    return MLDSA65PrivateKey.generate()


@dataclass
class Gen:
    """One generation of a person's account keys."""

    gen: int
    ed: Ed25519PrivateKey = field(default_factory=Ed25519PrivateKey.generate)
    pq: Any = field(default_factory=_pq_key)
    enc: str = field(default_factory=lambda: rand(1216))

    @property
    def ed_pk(self) -> str:
        return wire.b64u(self.ed.public_key().public_bytes_raw())

    @property
    def pq_pk(self) -> str:
        return wire.b64u(self.pq.public_key().public_bytes_raw())

    def hsign(self, name: str, value: Any) -> dict[str, str]:
        message = wire.signed_message(name, value)
        return {"ed": wire.b64u(self.ed.sign(message)), "pq": wire.b64u(self.pq.sign(message))}


@dataclass
class Device:
    user: str
    name: str = "Firefox on Linux"
    platform: str = "web"
    id: str = field(default_factory=lambda: rand(16))
    enc: str = field(default_factory=lambda: rand(1216))
    ed: Ed25519PrivateKey = field(default_factory=Ed25519PrivateKey.generate)

    def __post_init__(self) -> None:
        DEVICES[self.id] = self

    def sign(self, method: str, path: str, body: bytes, *, ts: int | None = None) -> str:
        """The ``X-Aird-Device-Sig`` value for one request (format §3.0)."""
        return reqsig.header_value(self.ed, method, path, body, ts=ts)

    @property
    def record(self) -> dict[str, Any]:
        return {
            "v": 1, "user": self.user, "id": self.id, "enc": self.enc,
            "ed": wire.b64u(self.ed.public_key().public_bytes_raw()),
            "name": self.name, "platform": self.platform, "created": NOW,
        }


class Person:
    """A person's keys as their browser would hold them."""

    def __init__(self, user: str) -> None:
        self.user = user
        self.gens: list[Gen] = [Gen(1)]
        self.devices: list[Device] = [Device(user)]
        self.unlock_pubs = {("recovery", "kit"): rand(1216), ("passphrase", "pass"): rand(1216)}

    @property
    def current(self) -> Gen:
        return self.gens[-1]

    @property
    def device(self) -> Device:
        return self.devices[0]

    def bundle(self, gen: Gen | None = None, *, prev: Gen | None = None) -> dict[str, Any]:
        keys = gen or self.current
        inner = {"v": 1, "user": self.user, "gen": keys.gen, "enc": keys.enc, "ed": keys.ed_pk, "pq": keys.pq_pk, "created": NOW}
        out: dict[str, Any] = {"bundle": inner, "self": keys.hsign("bundle", inner)}
        if prev is not None:
            out["prev"] = prev.hsign("bundle-next", inner)
        return out

    def keyring(self) -> dict[str, Any]:
        return {"v": 1, "iv": rand(12), "ct": rand(200)}

    def unlock(self, kind: str, uid: str, *, gen: Gen | None = None) -> dict[str, Any]:
        """An unlock record signed by *gen* (default: the current generation), format §3 plus ``sig``."""
        pub = self.unlock_pubs.setdefault((kind, uid), rand(1216))
        params: dict[str, Any] = {"created": NOW}
        if kind == "passphrase":
            params = {"salt": rand(16), "m": 65536, "t": 3, "p": 1}
        if kind == "passkey":
            params = {"salt": rand(32), "name": "Phone passkey"}
        signed = {"v": 1, "user": self.user, "kind": kind, "id": uid, "params": params, "pub": pub}
        sig = (gen or self.current).hsign("unlock", signed)
        return {"v": 1, "kind": kind, "id": uid, "params": params, "pub": pub, "wrap": wrap_for(pub), "sig": sig}

    def cert(self, device: Device, gen: Gen | None = None) -> dict[str, str]:
        return (gen or self.current).hsign("device", device.record)

    def device_body(self, device: Device | None = None) -> dict[str, Any]:
        found = device or self.device
        return {"record": found.record, "cert": self.cert(found), "wrap": wrap_for(found.enc)}

    def setup_body(self) -> dict[str, Any]:
        return {
            "bundle": self.bundle(),
            "keyring": self.keyring(),
            "unlocks": [self.unlock("recovery", "kit"), self.unlock("passphrase", "pass")],
            "device": self.device_body(),
        }

    def epoch(self, space: str, epoch: int, *, device: Device | None = None) -> dict[str, Any]:
        record = {
            "v": 1, "space": space, "epoch": epoch, "by": self.user, "dev": (device or self.device).id,
            "gen": self.current.gen, "commit": rand(32),
            "prevCt": {"iv": rand(12), "ct": rand(48)} if epoch > 1 else None, "at": NOW,
        }
        return {"record": record, "sig": self.current.hsign("epoch", record)}


# --------------------------------------------------------------------------- HTTP


class _TestAuth:
    """Signed in as X-Test-User (role X-Test-Role, session X-Test-Session)."""

    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        if not name:
            return None
        user = {"username": name, "role": self.request.headers.get("X-Test-Role", "user"), "must_change_password": False}
        session = self.request.headers.get("X-Test-Session")
        if session:
            user["_session_id"] = session
        return user


class KeysHttpTest(tornado.testing.AsyncHTTPTestCase):
    """Base class: ``self.call(path, method, body, user=…, device=…)`` against the keys routes."""

    def setUp(self):
        self.world = World()
        self.world.start()
        self.addCleanup(self.world.stop)
        self.db = self.world.connect()
        self.addCleanup(self.db.close)
        self.people: dict[str, Person] = {}
        self.sessions: dict[str, str] = {}
        super().setUp()

    def get_app(self):
        from aird.next.keys import routes

        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {})) for pattern, handler in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db, login_url="/login")

    def person(self, user: str) -> Person:
        if user not in self.people:
            self.people[user] = Person(user)
        return self.people[user]

    def session_for(self, user: str, key: str = "") -> str:
        """A real user_sessions row for *user* (one per *key*)."""
        from aird.db.sessions import create_session

        name = f"{user}:{key}"
        if name not in self.sessions:
            self.sessions[name] = create_session(self.db, username=user, user_role="user")
        return self.sessions[name]

    def raw(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", device: Any = None,
            session: str | None = None, headers: dict[str, str] | None = None, sign: bool = True,
            signer: "Device | None" = None, ts: int | None = None):
        """One request. Writes are signed like the real client (format §3.0).

        *device*: None = the person's first device on writes (none on reads); "" = no
        device header; an id or a :class:`Device`. *signer* signs instead of the
        device's own key; *ts* sets the signature time; ``sign=False`` sends no signature.
        """
        sent = {"Accept": "application/json", **(headers or {})}
        writing = method not in ("GET", "HEAD")
        if device is None and writing and user in self.people:
            device = self.people[user].device
        if isinstance(device, Device):
            device = device.id
        if user:
            sent["X-Test-User"] = user
        if device:
            sent["X-Aird-Device"] = device
        if session:
            sent["X-Test-Session"] = session
        if writing:
            sent["Cookie"] = f"_xsrf={XSRF}"
            sent["X-XSRFToken"] = XSRF
            if body is not None and not isinstance(body, bytes):
                body = json.dumps(body)
            if body is None and method != "DELETE":
                body = "{}"
            raw_body = body.encode("utf-8") if isinstance(body, str) else (body or b"")
            key = signer or (DEVICES.get(device) if device else None)
            if sign and key is not None and reqsig.HEADER not in sent:
                sent[reqsig.HEADER] = key.sign(method, path, raw_body, ts=ts)
        return self.fetch(path, method=method, body=body, headers=sent, follow_redirects=False, raise_error=False,
                          allow_nonstandard_methods=True)

    def call(self, path: str, method: str = "GET", body: Any = None, *, user: str | None = "ana", device: Any = None,
             session: str | None = None, expect: int | None = None, headers: dict[str, str] | None = None,
             **signing: Any) -> Any:
        response = self.raw(path, method, body, user=user, device=device, session=session, headers=headers, **signing)
        kind = response.headers.get("Content-Type", "")
        data = json.loads(response.body) if response.body and kind.startswith("application/json") else response.body
        if expect is not None:
            assert response.code == expect, (response.code, data)
        return data

    # -- common steps

    def turn_on(self, user: str = "ana") -> Person:
        """Set up *user*'s keys from their first device (linked to a real session)."""
        who = self.person(user)
        self.call("/api/keys/setup", "POST", who.setup_body(), user=user, device=who.device.id,
                  session=self.session_for(user), expect=200)
        return who

    def as_device(self, user: str, device: Device, path: str, method: str = "GET", body: Any = None, **kw: Any) -> Any:
        return self.call(path, method, body, user=user, device=device.id, **kw)


def space_path(space: str, tail: str = "") -> str:
    from urllib.parse import quote

    return "/api/keys/spaces/" + quote(space, safe="") + tail
