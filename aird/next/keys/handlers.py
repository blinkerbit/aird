"""HTTP for keys (flag ``e2ee``; JSON; writes need the XSRF header and a device signature,
:mod:`aird.next.keys.reqsig`). docs/e2ee-api.md §1.3, as built:

Account
``GET    /api/keys/me``                       → ``{state, gen?, keyring?, bundles, unlocks, devices, thisDevice?, rotateNeeded, require, migrations}``
``POST   /api/keys/setup``                    ``{bundle, keyring, unlocks, device:{record, cert, wrap}}`` → ``{state, gen, device}``
``POST   /api/keys/unlocks``                  ``{unlock}`` → ``{kind, id, log}`` (active device)
``DELETE /api/keys/unlocks/<kind>/<id>``      → ``{removed: true}`` (active device)
``POST   /api/keys/rotate``                   ``{bundle, keyring, unlocks:[{kind,id,unlock}], devices:[{id,wrap,cert}]}`` → ``{gen, spaces}`` (active device)
``POST   /api/keys/reset``                    ``{confirm:'RESET', bundle, keyring, unlocks, device}`` → ``{state, gen, device}``
                                             (403 ``fresh_sign_in`` unless the session is under 10 minutes old; then email + Notifications)
``POST   /api/keys/kit-email``                ``{blob}`` → ``{sentTo}``

Devices
``GET    /api/keys/devices``                  → ``[{id, state, name, platform, created, approvedAt, approvedBy, lastSeen, this}]``
``POST   /api/keys/devices``                  ``{record}`` → ``{id}`` (pending)
``POST   /api/keys/devices/<id>/approve``     ``{cert, wrap, via?}`` → ``{approved: true}``
``PATCH  /api/keys/devices/<id>``             ``{name}`` → ``{ok: true}``
``DELETE /api/keys/devices/<id>[?leaving=1]`` → ``{removed: true, wasActive, left}`` (``leaving=1`` from that device: no rotation)

Others
``GET    /api/keys/people?u=a&u=b[&after_a=<seq>]`` → ``{people: [{user, state, gen?, bundles?, devices?, log?, logNext?}]}`` with an ETag
``GET    /api/keys/log/<user>?after=<seq>``   → ``{user, log, logNext}``: the next 2000 entries, oldest first
``GET    /api/keys/migrations``               → ``{migrations: {section: {state, progress, updatedAt}}}``
``PUT    /api/keys/migrations/<section>``     ``{state, progress}`` → ``{section, state, progress, updatedAt}``

Spaces, vault and admin routes are in :mod:`aird.next.keys.space_handlers`,
:mod:`aird.next.keys.vault_handlers` and :mod:`aird.next.keys.admin_handlers`; the
device-signed admin recovery routes (``/api/keys/admin/*``) in :mod:`aird.next.keys.recovery_handlers`.
"""

from __future__ import annotations

import asyncio
from typing import Any

from aird.next.keys import accounts, alerts, devices, limits, migrations, schema
from aird.next.keys.errors import fail, malformed
from aird.next.keys.http import KeysHandler
from aird.next.keys.schema import connect

DEVICE = r"([A-Za-z0-9_-]{22})"


class MeHandler(KeysHandler):
    def get(self) -> None:
        self.send_json(accounts.me(self.kdb, self.username, self.device_id))


class SetupHandler(KeysHandler):
    max_body_bytes = 512 * 1024
    signed_record = ("device", "record")

    def post(self) -> None:
        username = self.username
        answer = accounts.setup(self.kdb, username, self.json_body(), session_id=self.session_id(), header_device=self.device_id)
        alerts.encryption_on(username)
        self.send_json(answer)


class UnlocksHandler(KeysHandler):
    def post(self) -> None:
        self.active_device()
        body = self.json_body()
        self.send_json(accounts.set_unlock(self.kdb, self.username, body.get("unlock")))


class UnlockHandler(KeysHandler):
    def delete(self, kind: str, unlock_id: str) -> None:
        self.active_device()
        accounts.remove_unlock(self.kdb, self.username, kind, unlock_id)
        self.send_json({"removed": True})


class RotateHandler(KeysHandler):
    max_body_bytes = 4 * 1024 * 1024

    def post(self) -> None:
        self.active_device()
        self.send_json(accounts.rotate(self.kdb, self.username, self.json_body()))


class ResetHandler(KeysHandler):
    max_body_bytes = 512 * 1024
    signed_record = ("device", "record")

    def post(self) -> None:
        username = self.username
        accounts.require_fresh_sign_in(self.kdb, username, self.session_id())
        body = self.json_body()
        answer = accounts.reset(self.kdb, username, body, session_id=self.session_id(), header_device=self.device_id)
        record = body["device"]["record"]
        alerts.encryption_reset(username, answer["device"], str(record.get("name") or ""), str(record.get("platform") or ""),
                                schema.now_ms())
        self.send_json(answer)


class KitEmailHandler(KeysHandler):
    max_body_bytes = alerts.MAX_KIT_BYTES + 1024

    async def post(self) -> None:
        blob = self.json_body().get("blob")
        if not isinstance(blob, str) or not 0 < len(blob) <= alerts.MAX_KIT_BYTES or any(ord(c) < 32 and c not in "\r\n" for c in blob):
            raise malformed("blob")
        username = self.username
        limits.check("kit", username)

        def work() -> str:
            conn = connect()
            if conn is None:
                return ""
            try:
                return alerts.send_kit(conn, username, blob)
            finally:
                conn.close()

        sent = await asyncio.get_running_loop().run_in_executor(None, work)
        if not sent:
            raise fail(503, "unavailable", "database")
        self.send_json({"sentTo": sent})


class DevicesHandler(KeysHandler):
    signed_record = ("record",)

    def get(self) -> None:
        self.send_json(devices.listing(self.kdb, self.username, self.device_id))

    def post(self) -> None:
        username = self.username
        limits.check("device", username)
        body = self.json_body()
        self.send_json(devices.create(self.kdb, username, body.get("record"), self.session_id(), self.device_id))


class DeviceHandler(KeysHandler):
    def patch(self, device_id: str) -> None:
        devices.rename(self.kdb, self.username, device_id, self.json_body().get("name"))
        self.send_json({"ok": True})

    def delete(self, device_id: str) -> None:
        # ?leaving=1 from the device itself (the request is signed by it): signing out, no rotation.
        leaving = self.get_query_argument("leaving", "") == "1" and device_id == self.device_id
        was_active = devices.remove(self.kdb, self.username, device_id, leaving=leaving)
        self.send_json({"removed": True, "wasActive": was_active, "left": leaving})


class ApproveHandler(KeysHandler):
    def pending_allowed(self) -> bool:
        """Self-approve: the pending device approving itself, after unlocking."""
        return bool(self.path_args) and self.path_args[0] == self.device_id

    def post(self, device_id: str) -> None:
        username = self.username
        done = devices.approve(self.kdb, username, device_id, self.device_id, self.json_body())
        alerts.device_added(username, device_id, done["name"], done["platform"])
        self.send_json({"approved": True})


def _after(handler: Any, name: str) -> int:
    raw = handler.get_query_argument(name, "") or ""
    if not raw:
        return 0
    if not raw.isdigit() or len(raw) > 16:
        raise malformed(name)
    return int(raw)


class PeopleHandler(KeysHandler):
    def get(self) -> None:
        wanted = [u.strip() for u in self.get_query_arguments("u") if u.strip()]
        names = list(dict.fromkeys(wanted))
        if not names or len(names) > accounts.MAX_PEOPLE or any(len(n) > 128 for n in names):
            raise malformed("u")
        after = {name: _after(self, f"after_{name}") for name in names}
        answer = {"people": accounts.people(self.kdb, names, after)}
        tag = accounts.etag(answer)
        self.set_header("ETag", tag)
        if (self.request.headers.get("If-None-Match") or "").strip() == tag:
            self.set_status(304)
            self.finish()
            return
        self.send_json(answer)


class LogHandler(KeysHandler):
    def get(self, user: str) -> None:
        from aird.next.keys import keylog
        from aird.next.keys.schema import ready

        log, log_next = keylog.page(ready(self.kdb), user, after=_after(self, "after"))
        self.send_json({"user": user, "log": log, "logNext": log_next})


class MigrationsHandler(KeysHandler):
    def get(self) -> None:
        self.send_json({"migrations": migrations.listing(self.kdb, self.username)})


class MigrationHandler(KeysHandler):
    def put(self, section: str) -> None:
        username = self.username
        limits.check_migration(username)
        self.send_json(migrations.put(self.kdb, username, section, self.json_body()))


def routes() -> list[tuple[str, Any]]:
    from aird.next.keys import admin_handlers, recovery_handlers, space_handlers, vault_handlers

    return [
        (r"/api/keys/me", MeHandler),
        (r"/api/keys/setup", SetupHandler),
        (r"/api/keys/unlocks", UnlocksHandler),
        (r"/api/keys/unlocks/(recovery|passphrase|passkey|admin)/([A-Za-z0-9_-]{1,1400})", UnlockHandler),
        (r"/api/keys/rotate", RotateHandler),
        (r"/api/keys/reset", ResetHandler),
        (r"/api/keys/kit-email", KitEmailHandler),
        (r"/api/keys/devices", DevicesHandler),
        (rf"/api/keys/devices/{DEVICE}", DeviceHandler),
        (rf"/api/keys/devices/{DEVICE}/approve", ApproveHandler),
        (r"/api/keys/people", PeopleHandler),
        (r"/api/keys/log/([^/?#]{1,128})", LogHandler),
        (r"/api/keys/migrations", MigrationsHandler),
        (r"/api/keys/migrations/([a-z][a-z0-9_-]{0,31})", MigrationHandler),
        *space_handlers.routes(),
        *vault_handlers.routes(),
        *admin_handlers.routes(),
        *recovery_handlers.routes(),
    ]
