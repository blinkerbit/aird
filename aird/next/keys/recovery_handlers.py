"""Admin recovery, the device-signed half (docs/e2ee-admin-recovery.md §4.2).

Each route is a :class:`~aird.next.keys.http.KeysHandler` (flag ``e2ee``; writes
signed by the caller's own device, format §3.0), answers 404 ``not_found``
without the deploy setting (:func:`aird.next.keys.adminrecovery.enabled`), and
needs an admin (403 ``admin_only``) calling from one of their own active devices
(403 ``forbidden`` / ``device_required``).

``POST /api/keys/admin/key``                    ``{record, sig}`` → ``{id}``: the new current recovery key
                                                (audited ``e2ee_admin_key``)
``GET  /api/keys/admin/recover/<user>``         → ``{user, gen, keyring, bundles, unlock, pending:[{record}]}``,
                                                404 ``no_lock`` (audited ``e2ee_recover_read``)
``POST /api/keys/admin/recover/<user>/approve`` ``{device, cert, wrap}`` → ``{ok: true}``: ``devices.approve``
                                                with ``approved_by = "admin:<caller>"``, the person's
                                                new-device alert (audited ``e2ee_recover``)
"""

from __future__ import annotations

from typing import Any

from aird.next import flags
from aird.next.admin.base import _abac_denies, audit
from aird.next.keys import adminrecovery, alerts, devices, verify
from aird.next.keys.errors import fail, malformed
from aird.next.keys.http import FLAG, KeysHandler

USER = r"([^/?#]{1,128})"


class _AdminDevice(KeysHandler):
    """A keys route for admins only, while the deploy setting is on."""

    def prepare(self) -> None:
        if flags.enabled(FLAG) and not adminrecovery.enabled():
            raise fail(404, "not_found")
        super().prepare()
        if self._finished:
            return
        if not self.is_admin_user() or _abac_denies(self):
            raise fail(403, "admin_only")


class AdminKeyHandler(_AdminDevice):
    def post(self) -> None:
        self.active_device()
        answer = adminrecovery.add_key(self.kdb, self.username, self.json_body())
        if answer["new"]:
            audit(self, "e2ee_admin_key", f"id={answer['id']}")
        self.send_json({"id": answer["id"]})


class RecoverHandler(_AdminDevice):
    def get(self, user: str) -> None:
        self.active_device()
        answer = adminrecovery.recover_material(self.kdb, user)
        audit(self, "e2ee_recover_read", f"user={user}")
        self.send_json(answer)


class RecoverApproveHandler(_AdminDevice):
    def post(self, user: str) -> None:
        self.active_device()
        body = self.json_body()
        device_id = body.get("device")
        if not isinstance(device_id, str) or not verify.DEVICE_ID_RE.match(device_id):
            raise malformed("device")
        adminrecovery.require_lock(self.kdb, user)
        done = devices.approve(
            self.kdb, user, device_id, None, {"cert": body.get("cert"), "wrap": body.get("wrap")},
            approved_by_override=f"admin:{self.username}",
        )
        alerts.device_added(user, device_id, done["name"], done["platform"])
        audit(self, "e2ee_recover", f"user={user}, device={device_id}")
        self.send_json({"ok": True})


def routes() -> list[tuple[str, Any]]:
    return [
        (r"/api/keys/admin/key", AdminKeyHandler),
        (rf"/api/keys/admin/recover/{USER}", RecoverHandler),
        (rf"/api/keys/admin/recover/{USER}/approve", RecoverApproveHandler),
    ]
