"""Admin → Security for end-to-end encryption (flag ``e2ee``; admins only, as other admin JSON routes).

``GET /api/admin/keys/settings``  → ``{require, inactiveDays}``
``PUT /api/admin/keys/settings``  ``{require?, inactiveDays?}`` (7–3650) → the same, saved (audited)
``GET /api/admin/keys/people``    → ``[{user, state, devices, lastSeen, createdAt}]``: no keys, no content

``require`` is reported to every client in ``GET /api/keys/me``; it stays off
until the updated Android app is out (docs/e2ee-plan.md §3).

Admin recovery (docs/e2ee-admin-recovery.md §4.1; 404 ``not_found`` without the
deploy setting, :func:`aird.next.keys.adminrecovery.enabled`). No keys, no wraps:

``GET  /api/admin/keys/recovery``          → ``{key, history, rules, counts}``
``POST /api/admin/keys/recovery/preview``  ``{domains, people, patterns}`` (unsaved) → ``{total, people}`` (≤ 500 listed)
``PUT  /api/admin/keys/recovery/rules``    ``{domains, people, patterns}`` → as GET; unmarked accounts lose their
                                          admin lock (``unlock-remove``, ``rotate_needed``); audited ``e2ee_managed``
``GET  /api/admin/keys/recovery/people?q=`` → ``{total, people}``: the managed accounts and their status
"""

from __future__ import annotations

from typing import Any

from aird.next import flags
from aird.next.admin.base import AdminJsonHandler
from aird.next.keys import adminrecovery, verify
from aird.next.keys.errors import fail
from aird.next.keys.http import KeysDb
from aird.next.keys.schema import INACTIVE_DAYS_RANGE, config, ready, set_value


class _Admin(KeysDb, AdminJsonHandler):
    flag = "e2ee"


def _settings(conn: Any) -> dict[str, Any]:
    found = config(conn)
    return {"require": bool(found["require"]), "inactiveDays": int(found["inactive_days"])}


class SettingsHandler(_Admin):
    def get(self) -> None:
        self.send_json(_settings(self.kdb))

    def put(self) -> None:
        body = self.json_body()
        changes: list[str] = []
        if "require" in body:
            if not isinstance(body["require"], bool):
                raise verify.malformed("require")
            set_value(self.kdb, "require", body["require"])
            changes.append(f"require={body['require']}")
        if "inactiveDays" in body:
            low, high = INACTIVE_DAYS_RANGE
            days = verify.integer(body["inactiveDays"], "inactiveDays", low=low, high=high)
            set_value(self.kdb, "inactive_days", days)
            changes.append(f"inactive_days={days}")
        if changes:
            self.audit("e2ee_settings", ", ".join(changes))
        self.send_json(_settings(self.kdb))


class PeopleHandler(_Admin):
    def get(self) -> None:
        rows = ready(self.kdb)
        accounts = {str(r["username"]): r for r in rows.execute("SELECT * FROM e2e_accounts WHERE state = 'on'")}
        counts: dict[str, tuple[int, int | None]] = {}
        for r in rows.execute(
            "SELECT username, COUNT(*) AS n, MAX(last_seen) AS seen FROM e2e_devices WHERE state = 'active' GROUP BY username"
        ):
            counts[str(r["username"])] = (int(r["n"]), int(r["seen"]) if r["seen"] is not None else None)
        try:
            users = [str(r["username"]) for r in rows.execute("SELECT username FROM users WHERE active = 1 ORDER BY username")]
        except Exception:  # noqa: BLE001 - a database without the users table
            users = sorted(accounts)
        out = []
        for name in sorted(set(users) | set(accounts)):
            account = accounts.get(name)
            active, seen = counts.get(name, (0, None))
            out.append(
                {
                    "user": name,
                    "state": "on" if account is not None else "off",
                    "devices": active,
                    "lastSeen": seen,
                    "createdAt": int(account["created_at"]) if account is not None else None,
                }
            )
        self.send_json(out)


class _Recovery(_Admin):
    """Admin recovery: 404 ``not_found`` while the deploy setting is off (after the flag's own 404)."""

    def prepare(self) -> None:
        if flags.enabled(self.flag or "e2ee") and not adminrecovery.enabled():
            raise fail(404, "not_found")
        super().prepare()


class RecoveryHandler(_Recovery):
    def get(self) -> None:
        self.send_json(adminrecovery.overview(self.kdb))


class RecoveryPreviewHandler(_Recovery):
    max_body_bytes = 512 * 1024

    def post(self) -> None:
        rules = adminrecovery.parse_rules(self.kdb, self.json_body())
        self.send_json(adminrecovery.listing(self.kdb, rules))


class RecoveryRulesHandler(_Recovery):
    max_body_bytes = 512 * 1024

    def put(self) -> None:
        rules = adminrecovery.parse_rules(self.kdb, self.json_body())
        adminrecovery.save_rules(self.kdb, rules)
        unmarked = adminrecovery.unmark(self.kdb, rules)
        answer = adminrecovery.overview(self.kdb)
        found = answer["counts"]
        self.audit(
            "e2ee_managed",
            f"domains={len(rules.domains)}, people={len(rules.people)}, patterns={len(rules.patterns)}, "
            f"managed={found['managed']}, protected={found['protected']}, waiting={found['waiting']}, "
            f"off={found['off']}, unmarked={len(unmarked)}",
        )
        self.send_json(answer)


class RecoveryPeopleHandler(_Recovery):
    def get(self) -> None:
        query = (self.get_query_argument("q", "") or "")[:200]
        self.send_json(adminrecovery.listing(self.kdb, adminrecovery.load_rules(self.kdb), query=query))


def routes() -> list[tuple[str, Any]]:
    return [
        (r"/api/admin/keys/settings", SettingsHandler),
        (r"/api/admin/keys/people", PeopleHandler),
        (r"/api/admin/keys/recovery", RecoveryHandler),
        (r"/api/admin/keys/recovery/preview", RecoveryPreviewHandler),
        (r"/api/admin/keys/recovery/rules", RecoveryRulesHandler),
        (r"/api/admin/keys/recovery/people", RecoveryPeopleHandler),
    ]
