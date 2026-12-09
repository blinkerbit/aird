"""The new-UI switches over JSON (``UiNext*`` in the wire schema).

``GET /api/ui-next``: each section of the deployed build with this person's
switch, its default and whether they may change it. ``PUT /api/ui-next/<id>``
``{mode: 0|1|null}`` sets their own (null: follow the default); allowed when the
section lets people switch, and always for admins. Admins also have
``PUT /api/ui-next/<id>/policy {default, optIn}``, ``GET /api/ui-next/<id>/people``
and ``PUT /api/ui-next/<id>/people/<username> {mode}``.
"""

from __future__ import annotations

from typing import Any

from aird.next import flags, shell
from aird.next.core import staging
from aird.next.core.http import ApiError, NextJsonHandler

_MODES = (shell.MODE_OLD, shell.MODE_NEW)


def _mode(body: dict[str, Any], *, nullable: bool) -> int | None:
    mode = body.get("mode")
    if mode is None and nullable and "mode" in body:
        return None
    if isinstance(mode, bool) or mode not in _MODES:
        raise ApiError(400, "bad_request", "mode must be 0 or 1" + (" or null" if nullable else ""))
    return int(mode)


def _sections() -> list[shell.Section]:
    build = shell.current_build()
    if build is None:
        return []
    on_staging = staging.is_staging()
    return [section for section in build.sections if on_staging or not section.staging]


def state(handler: Any) -> dict[str, Any]:
    username = handler.username
    conn = handler.db_conn
    is_admin = bool(handler.is_admin_user())
    rules = shell.policies(conn)
    own = shell.own_choices(conn, username)
    sections = _sections()
    current = shell.switches_for(conn, username, [section.id for section in sections])
    out = []
    for section in sections:
        rule = rules.get(section.id, {})
        out.append(
            {
                "id": section.id,
                "mode": shell.MODE_NEW if section.staging else current.get(section.id, shell.MODE_OLD),
                "own": own.get(section.id),
                "default": rule.get("default", shell.MODE_OLD),
                "optIn": bool(rule.get("optIn")),
                "maySwitch": not section.staging and (is_admin or bool(rule.get("optIn"))),
                "mayUse": not section.plugin or shell.plugin_on(section.plugin, username, conn),
            }
        )
    return {"sections": out, "isAdmin": is_admin}


class _Base(NextJsonHandler):
    flag = flags.NEXT_SHELL

    def _section(self, section_id: str) -> shell.Section:
        section = next((s for s in _sections() if s.id == section_id), None)
        if section is None or section.staging:
            raise ApiError(404, "not_found")
        return section

    def _admin(self) -> None:
        if not self.is_admin_user():
            raise ApiError(403, "forbidden", "admin_only")


class UiNextHandler(_Base):
    def get(self) -> None:
        self.send_json(state(self))


class UiNextOwnHandler(_Base):
    def put(self, section_id: str) -> None:
        section = self._section(section_id)
        mode = _mode(self.json_body(), nullable=True)
        if not shell.may_switch(self.db_conn, section.id, is_admin=bool(self.is_admin_user())):
            raise ApiError(403, "forbidden", "switch_not_offered")
        shell.set_own_choice(self.db_conn, self.username, section.id, mode, by=self.username)
        self.send_json(state(self))


class UiNextPolicyHandler(_Base):
    def put(self, section_id: str) -> None:
        self._admin()
        section = self._section(section_id)
        body = self.json_body()
        default = _mode({"mode": body.get("default")}, nullable=False)
        opt_in = body.get("optIn")
        if not isinstance(opt_in, bool):
            raise ApiError(400, "bad_request", "optIn must be true or false")
        shell.set_policy(self.db_conn, section.id, default=int(default or 0), opt_in=opt_in, by=self.username)
        self.send_json(state(self))


class UiNextPeopleHandler(_Base):
    def get(self, section_id: str) -> None:
        self._admin()
        section = self._section(section_id)
        self.send_json({"people": shell.people_with_choice(self.db_conn, section.id)})


class UiNextPersonHandler(_Base):
    def put(self, section_id: str, username: str) -> None:
        from aird.db import get_user_by_username

        self._admin()
        section = self._section(section_id)
        mode = _mode(self.json_body(), nullable=True)
        if get_user_by_username(self.db_conn, username) is None:
            raise ApiError(404, "not_found", "no_such_person")
        shell.set_own_choice(self.db_conn, username, section.id, mode, by=self.username)
        self.send_json({"people": shell.people_with_choice(self.db_conn, section.id)})
