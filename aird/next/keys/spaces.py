"""Spaces, epochs, wraps and grants (docs/e2ee-format.md §5, docs/e2ee-api.md §1.3–§1.4).

A space is ``kind:id``. Each kind's section registers who may hold its key
(:func:`register_space_kind`); this module keeps, per space, its state
(``plain`` or ``e2e``), its newest epoch, the newest wrap of each member, the
grants still to fill, and the members it last saw (``e2e_space_members``).

Membership changes are noticed by comparing the resolver's answer with the
members stored last time (:func:`sync`): removed people lose their wrap at
once and the space is marked ``rotate_needed``; people who are on but have no
wrap at the current epoch get a grant; ``ready`` is whether everyone is on.
A resolver that fails changes nothing (it is never taken to mean "nobody").

Built-in kinds: ``self:<user>`` (just that person) here, and
``vault:<owner>/<folderId>`` in :mod:`aird.next.keys.vault`.
"""

from __future__ import annotations

import logging
import re
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from aird.next import flags
from aird.next.keys import store, verify
from aird.next.keys.errors import PlainRejected, fail, malformed
from aird.next.keys.live import Outbox
from aird.next.keys.schema import Rows, dumps, loads, now_ms, ready, write

logger = logging.getLogger(__name__)

FLAG = "e2ee"
KIND_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")
#: Newest epochs in one answer (``?before=`` for more).
EPOCHS_PAGE = 20
#: Wraps in one request (a space of this many people who are on).
MAX_WRAPS = 2000
#: Spaces in one batch request.
MAX_BATCH = 200

Members = Callable[[Any, str], "set[str] | frozenset[str] | list[str]"]
Public = Callable[[Any, str], bool]


@dataclass(frozen=True)
class SpaceKind:
    name: str
    members: Members
    public: Public | None = None


_kinds: dict[str, SpaceKind] = {}


def register_space_kind(kind: str, members: Members, *, public: Public | None = None) -> None:
    """Say who may hold the key of spaces ``<kind>:<id>``.

    ``members(conn, ref_id) -> set[str]``: who may hold it now (usernames).
    ``public(conn, ref_id) -> bool``: public items (anyone in the organisation
    may open them) never become end-to-end.
    Register at import time of a module every worker imports. Registering the
    same kind again replaces it.
    """
    if not KIND_RE.match(kind or ""):
        raise ValueError(f"bad space kind {kind!r}")
    _kinds[kind] = SpaceKind(kind, members, public)


def registered() -> dict[str, SpaceKind]:
    return dict(_kinds)


def parse(space: Any) -> tuple[str, str]:
    """``(kind, ref_id)`` of a space id; 422 ``malformed`` or 404 ``unknown_kind``."""
    if not isinstance(space, str) or not verify.SPACE_RE.match(space):
        raise malformed("space")
    kind, _sep, ref_id = space.partition(":")
    if kind not in _kinds:
        raise fail(404, "unknown_kind", kind)
    return kind, ref_id


def resolve(conn: Any, kind: str, ref_id: str) -> tuple[set[str], bool]:
    """``(members, public)`` from the kind's resolver. Raises whatever the resolver raises."""
    spec = _kinds[kind]
    target = conn.conn if isinstance(conn, Rows) else conn
    members = {str(m) for m in (spec.members(target, ref_id) or ()) if m}
    public = bool(spec.public(target, ref_id)) if spec.public is not None else False
    return members, public


# --------------------------------------------------------------------------- state


@dataclass(frozen=True)
class SpaceState:
    """What sections ask before reading or writing a space (``keys.space_state``)."""

    space: str
    kind: str = ""
    state: str = "plain"
    epoch: int = 0
    ready: bool = False
    rotate_needed: bool = False
    public: bool = False
    members: tuple[str, ...] = ()
    on: frozenset[str] = field(default_factory=frozenset)

    @property
    def e2e(self) -> bool:
        return self.state == "e2e"

    @property
    def waiting(self) -> list[str]:
        """Members who haven't turned encryption on yet."""
        return sorted(set(self.members) - set(self.on))


def _row(rows: Rows, space: str) -> sqlite3.Row | None:
    return rows.execute("SELECT * FROM e2e_spaces WHERE space = ?", (space,)).fetchone()


def _ready_flag(kind: str, members: set[str], on: set[str], public: bool) -> bool:
    return bool(members) and not public and members <= on


def space_state(conn: Any, space: str) -> SpaceState:
    """The state of *space* now (members from its resolver; nothing is written).

    With the flag off, or for a kind nobody registered, every space is plain.
    """
    if not flags.enabled(FLAG) or not isinstance(space, str) or not verify.SPACE_RE.match(space):
        return SpaceState(space=str(space))
    kind, _sep, ref_id = space.partition(":")
    if kind not in _kinds:
        return SpaceState(space=space, kind=kind)
    rows = ready(conn)
    members, public = resolve(rows, kind, ref_id)
    on = store.on_users(rows, members)
    row = _row(rows, space)
    return SpaceState(
        space=space,
        kind=kind,
        state=str(row["state"]) if row is not None else "plain",
        epoch=int(row["epoch"]) if row is not None else 0,
        ready=_ready_flag(kind, members, on, public),
        rotate_needed=bool(row["rotate_needed"]) if row is not None else False,
        public=public,
        members=tuple(sorted(members)),
        on=frozenset(on),
    )


def require_sealed(conn: Any, space: str, values: dict[str, Any]) -> None:
    """Raise :class:`PlainRejected` if *space* is end-to-end and a non-empty value isn't sealed.

    Reads one row; nothing happens while the flag is off or the space is plain.
    """
    if not flags.enabled(FLAG):
        return
    row = ready(conn).execute("SELECT state FROM e2e_spaces WHERE space = ?", (space,)).fetchone()
    if row is None or row["state"] != "e2e":
        return
    bad = [name for name, value in values.items() if value not in (None, "") and not verify.is_sealed(value)]
    if bad:
        raise PlainRejected(space, bad)


def is_on(conn: Any, username: str) -> bool:
    """Whether *username* has turned encryption on (False while the flag is off)."""
    if not flags.enabled(FLAG) or not username:
        return False
    return store.account(ready(conn), username) is not None


# --------------------------------------------------------------------------- membership


@dataclass
class _Plan:
    space: str
    kind: str
    ref_id: str
    members: set[str]
    public: bool
    on: set[str]
    row: sqlite3.Row | None
    stored: set[str]
    holders: dict[str, int]
    grants: set[str]
    removed: set[str] = field(default_factory=set)
    want_grants: set[str] = field(default_factory=set)
    ready: bool = False
    rotate: bool = False

    @property
    def epoch(self) -> int:
        return int(self.row["epoch"]) if self.row is not None else 0

    @property
    def e2e(self) -> bool:
        return self.row is not None and self.row["state"] == "e2e"

    @property
    def changes(self) -> bool:
        if self.row is None:
            return True
        return bool(
            self.removed
            or self.members != self.stored
            or self.want_grants != self.grants
            or bool(self.row["ready"]) != self.ready
            or (self.rotate and not self.row["rotate_needed"])
        )


def _plan(rows: Rows, space: str, kind: str, ref_id: str, members: set[str], public: bool) -> _Plan:
    row = _row(rows, space)
    stored = {str(r["member"]) for r in rows.execute("SELECT member FROM e2e_space_members WHERE space = ?", (space,))}
    holders = {str(r["member"]): int(r["epoch"]) for r in rows.execute("SELECT member, epoch FROM e2e_wraps WHERE space = ?", (space,))}
    grants = {str(r["member"]) for r in rows.execute("SELECT member FROM e2e_grants WHERE space = ?", (space,))}
    on = store.on_users(rows, members)
    plan = _Plan(space, kind, ref_id, members, public, on, row, stored, holders, grants)
    plan.removed = (stored | set(holders) | grants) - members
    plan.ready = _ready_flag(kind, members, on, public)
    if plan.e2e:
        plan.want_grants = {m for m in members & on if holders.get(m) != plan.epoch}
        plan.rotate = bool((stored | set(holders)) - members)
    return plan


def _apply(rows: Rows, plan: _Plan, outbox: Outbox) -> None:
    now = now_ms()
    space = plan.space
    if plan.row is None:
        rows.execute(
            "INSERT INTO e2e_spaces (space, kind, ref_id, state, epoch, rotate_needed, ready, created_at, updated_at) "
            "VALUES (?, ?, ?, 'plain', 0, 0, ?, ?, ?)",
            (space, plan.kind, plan.ref_id, int(plan.ready), now, now),
        )
    for gone in sorted(plan.removed):
        rows.execute("DELETE FROM e2e_wraps WHERE space = ? AND member = ?", (space, gone))
        rows.execute("DELETE FROM e2e_grants WHERE space = ? AND member = ?", (space, gone))
    for gone in sorted(plan.stored - plan.members):
        rows.execute("DELETE FROM e2e_space_members WHERE space = ? AND member = ?", (space, gone))
    for added in sorted(plan.members - plan.stored):
        rows.execute("INSERT OR IGNORE INTO e2e_space_members (space, member) VALUES (?, ?)", (space, added))
    new_grants = plan.want_grants - plan.grants
    for member in sorted(plan.grants - plan.want_grants):
        rows.execute("DELETE FROM e2e_grants WHERE space = ? AND member = ?", (space, member))
    for member in sorted(new_grants):
        rows.execute("INSERT OR IGNORE INTO e2e_grants (space, member, created_at) VALUES (?, ?, ?)", (space, member, now))
    was_ready = bool(plan.row["ready"]) if plan.row is not None else False
    was_rotate = bool(plan.row["rotate_needed"]) if plan.row is not None else False
    rotate = was_rotate or plan.rotate
    rows.execute(
        "UPDATE e2e_spaces SET ready = ?, rotate_needed = ?, updated_at = ? WHERE space = ?",
        (int(plan.ready), int(rotate), now, space),
    )
    present = plan.members & plan.on
    if new_grants:
        keyholders = {m for m, e in plan.holders.items() if e == plan.epoch and m in plan.members}
        outbox.add(keyholders, "grant", space)
    if rotate and not was_rotate:
        outbox.add(present, "rotate", space)
    if plan.ready and not was_ready and not plan.e2e:
        outbox.add(present, "ready", space)


def sync(conn: Any, space: str, *, members: set[str] | None = None, public: bool | None = None, announce_ready: bool = True) -> _Plan:
    """Bring *space*'s stored members, wraps, grants and ``ready`` up to date (commits only when something changed).

    Returns the plan it acted on. Raises if the kind's resolver fails. *announce_ready*
    False drops the ``ready`` event (a new epoch for the space is about to follow).
    """
    kind, ref_id = parse(space)
    rows = ready(conn)
    if members is None or public is None:
        members, public = resolve(rows, kind, ref_id)
    plan = _plan(rows, space, kind, ref_id, members, public)
    if not plan.changes:
        return plan
    outbox = Outbox()
    with write(rows) as tx:
        plan = _plan(tx, space, kind, ref_id, members, public)
        if plan.changes:
            _apply(tx, plan, outbox)
    if not announce_ready:
        outbox.items = [item for item in outbox.items if item[1] != "ready"]
    outbox.send()
    return _plan(rows, space, kind, ref_id, members, public)


def members_changed(conn: Any, space: str) -> None:
    """Call after changing who is in *space*: grants, removed members' wraps, ``rotate_needed`` and ``ready``.

    Never raises (a failing resolver is logged); does nothing while the flag is off.
    """
    if not flags.enabled(FLAG):
        return
    try:
        sync(conn, space)
    except Exception:
        logger.warning("keys: members_changed(%s) failed", space, exc_info=True)


def forget_space(conn: Any, space: str) -> None:
    """The item behind *space* was deleted: drop everything kept for it (commits)."""
    if not isinstance(space, str):
        return
    with write(conn) as rows:
        for table in ("e2e_wraps", "e2e_grants", "e2e_epochs", "e2e_space_members", "e2e_spaces"):
            rows.execute(f"DELETE FROM {table} WHERE space = ?", (space,))  # noqa: S608 - fixed names


def spaces_of(rows: Rows, username: str) -> list[str]:
    """Known spaces *username* was a member of when last looked at."""
    return [str(r["space"]) for r in rows.execute("SELECT space FROM e2e_space_members WHERE member = ? ORDER BY space", (username,))]


def refresh_person(conn: Any, username: str) -> int:
    """Look again at every known space *username* is in (they just turned encryption on, or reset)."""
    count = 0
    for space in spaces_of(ready(conn), username):
        if space.partition(":")[0] not in _kinds:
            continue
        try:
            sync(conn, space)
            count += 1
        except Exception:
            logger.warning("keys: refreshing %s for %s failed", space, username, exc_info=True)
    return count


# --------------------------------------------------------------------------- answers


def _epochs(rows: Rows, space: str, *, limit: int, before: int | None) -> list[dict[str, Any]]:
    sql = "SELECT record_json FROM e2e_epochs WHERE space = ?"
    args: list[Any] = [space]
    if before is not None:
        sql += " AND epoch < ?"
        args.append(int(before))
    sql += " ORDER BY epoch DESC LIMIT ?"
    args.append(int(limit))
    return [loads(r["record_json"]) for r in rows.execute(sql, args)]


def describe(conn: Any, space: str, caller: str, *, limit: int = EPOCHS_PAGE, before: int | None = None) -> dict[str, Any]:
    """``GET /api/keys/spaces/<space>``'s answer; 403 ``not_member`` unless *caller* is in it."""
    plan = sync(conn, space)
    if caller not in plan.members:
        raise fail(403, "not_member", space)
    rows = ready(conn)
    row = _row(rows, space)
    out: dict[str, Any] = {
        "space": space,
        "kind": plan.kind,
        "state": str(row["state"]) if row is not None else "plain",
        "epoch": int(row["epoch"]) if row is not None else 0,
        "rotateNeeded": bool(row["rotate_needed"]) if row is not None else False,
        "ready": plan.ready,
        "public": plan.public,
        "members": [{"user": m, "on": m in plan.on} for m in sorted(plan.members)],
        "waiting": sorted(plan.members - plan.on),
        "epochs": _epochs(rows, space, limit=limit, before=before),
    }
    mine = rows.execute("SELECT epoch, gen, wrap_json FROM e2e_wraps WHERE space = ? AND member = ?", (space, caller)).fetchone()
    if mine is not None:
        out["myWrap"] = {"epoch": int(mine["epoch"]), "gen": int(mine["gen"]), "wrap": loads(mine["wrap_json"])}
    return out


def describe_many(conn: Any, spaces: list[Any], caller: str) -> list[dict[str, Any]]:
    """``POST /api/keys/spaces/batch``: each answer with only its newest epoch, or ``{space, error}``."""
    from aird.next.keys.errors import KeysError

    out: list[dict[str, Any]] = []
    for space in spaces:
        try:
            out.append(describe(conn, space, caller, limit=1))
        except KeysError as exc:
            out.append({"space": space if isinstance(space, str) else "", "error": exc.code})
        except Exception:
            logger.warning("keys: describing %r failed", space, exc_info=True)
            out.append({"space": space if isinstance(space, str) else "", "error": "unavailable"})
    return out


def _check_wraps(rows: Rows, wraps: dict[str, Any], people: set[str]) -> dict[str, tuple[int, dict[str, Any]]]:
    """Each wrap for one of *people*, checked against their newest bundle: ``member -> (gen, wrap)``."""
    keys = store.newest_bundles(rows, people)
    checked: dict[str, tuple[int, dict[str, Any]]] = {}
    for member in sorted(people):
        if member not in keys:
            continue
        gen, stored = keys[member]
        checked[member] = (gen, verify.wrap(wraps[member], f"wraps.{member}", for_key=stored["bundle"]["enc"]))
    return checked


def _caller_device(rows: Rows, caller: str, device_id: str | None) -> None:
    if not device_id:
        raise fail(403, "forbidden", "device_required")
    found = store.device(rows, caller, device_id)
    if found is None or found["state"] != "active":
        raise fail(403, "forbidden", "device_required")


def new_epoch(conn: Any, space: str, caller: str, device_id: str | None, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/keys/spaces/<space>/epochs`` (see docs/e2ee-api.md §1.3). Atomic."""
    kind, _ref = parse(space)
    record = verify.epoch_record(body.get("record"), space)
    sig = verify.hybrid_sig(body.get("sig"), "sig")
    wraps = verify.obj(body.get("wraps"), "wraps")
    if len(wraps) > MAX_WRAPS:
        raise fail(413, "too_large", "wraps")
    legacy = body.get("legacy")
    members, public = resolve(ready(conn), kind, _ref)
    sync(conn, space, members=members, public=public, announce_ready=False)
    outbox = Outbox()
    with write(conn) as rows:
        plan = _plan(rows, space, kind, _ref, members, public)
        if caller not in plan.members:
            raise fail(403, "not_member", space)
        account = store.account(rows, caller)
        if account is None:
            raise fail(409, "not_on")
        _caller_device(rows, caller, device_id)
        if record["by"] != caller:
            raise malformed("record.by")
        if record["dev"] != device_id:
            raise malformed("record.dev")
        if record["gen"] != int(account["gen"]):
            raise malformed("record.gen")
        signer = store.bundle(rows, caller, record["gen"])
        if signer is None:
            raise malformed("record.gen")
        verify.check_hybrid(sig, ed_pk=signer["bundle"]["ed"], pq_pk=signer["bundle"]["pq"], name="epoch", signed=record, where="sig")
        if record["epoch"] != plan.epoch + 1:
            raise fail(409, "stale_epoch", space, epoch=plan.epoch)
        if record["epoch"] == 1 and kind != "self" and len(plan.members) > 1 and not plan.ready:
            raise fail(409, "not_ready", space, waiting=sorted(plan.members - plan.on))
        present = plan.members & plan.on
        missing = sorted(present - set(wraps))
        if missing:
            raise fail(422, "missing_wraps", space, missing=missing)
        checked = _check_wraps(rows, wraps, present)
        ignored = sorted(set(wraps) - present)
        now = now_ms()
        if legacy is not None:
            _legacy(rows, kind, space, caller, plan, record, legacy, now)
        rows.execute(
            "INSERT INTO e2e_epochs (space, epoch, record_json, created_at) VALUES (?, ?, ?, ?)",
            (space, record["epoch"], dumps({"record": record, "sig": sig}), now),
        )
        rows.execute("DELETE FROM e2e_wraps WHERE space = ?", (space,))
        for member, (gen, item) in checked.items():
            rows.execute(
                "INSERT INTO e2e_wraps (space, member, epoch, gen, wrap_json, by, created_at) VALUES (?,?,?,?,?,?,?)",
                (space, member, record["epoch"], gen, dumps(item), caller, now),
            )
        rows.execute("DELETE FROM e2e_grants WHERE space = ?", (space,))
        rows.execute(
            "UPDATE e2e_spaces SET epoch = ?, state = 'e2e', rotate_needed = 0, updated_at = ? WHERE space = ?",
            (record["epoch"], now, space),
        )
        outbox.add(present, "epoch", space)
    outbox.send()
    if record["epoch"] == 1:
        _turned_e2e(conn, space, kind, plan.members)
    return {"space": space, "epoch": record["epoch"], "ignored": ignored}


#: Kinds whose spaces never held readable words (sealed from the start): their first key marks nothing for VACUUM.
SEALED_FROM_START = frozenset({"self", "vault"})


def _turned_e2e(conn: Any, space: str, kind: str, members: set[str]) -> None:
    """The space's first key: old plain copies of its title elsewhere get fallback words (aird.next.refs.blank),
    and the databases that held its readable words are marked for the nightly VACUUM (aird.next.keys.vacuum)."""
    try:
        from aird.next.refs import blank

        blank.space_turned_e2e(conn, space)
    except Exception:  # noqa: BLE001 - the key is saved either way
        logger.warning("keys: blanking old titles of %s failed", space, exc_info=True)
    if kind in SEALED_FROM_START:
        return
    from aird.next.keys import vacuum

    chats = [f"{vacuum.CHAT}{member}" for member in sorted(members)] if kind == "chat" else []
    vacuum.mark_dirty(vacuum.MAIN, *chats, conn=conn)


def _legacy(rows: Rows, kind: str, space: str, caller: str, plan: _Plan, record: dict[str, Any], legacy: Any, now: int) -> None:
    """``legacy: {epoch0: {record, sig}}``: chat's imported P-256 key as epoch 0 (format §6.4)."""
    if kind != "chat" or record["epoch"] != 1 or plan.epoch != 0:
        raise malformed("legacy")
    zero = verify.obj(verify.obj(legacy, "legacy").get("epoch0"), "legacy.epoch0")
    zero_record = verify.epoch_record(zero.get("record"), space, "legacy.epoch0.record")
    zero_sig = verify.hybrid_sig(zero.get("sig"), "legacy.epoch0.sig")
    if zero_record["epoch"] != 0 or zero_record["by"] != caller:
        raise malformed("legacy.epoch0.record")
    signer = store.bundle(rows, caller, zero_record["gen"])
    if signer is None:
        raise malformed("legacy.epoch0.record.gen")
    verify.check_hybrid(zero_sig, ed_pk=signer["bundle"]["ed"], pq_pk=signer["bundle"]["pq"], name="epoch",
                        signed=zero_record, where="legacy.epoch0.sig")
    rows.execute(
        "INSERT OR REPLACE INTO e2e_epochs (space, epoch, record_json, created_at) VALUES (?, 0, ?, ?)",
        (space, dumps({"record": zero_record, "sig": zero_sig}), now),
    )


def fill_wraps(conn: Any, space: str, caller: str, device_id: str | None, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/keys/spaces/<space>/wraps``: fill grants at the current epoch.

    Only for members who are on and have no wrap at that epoch yet (others are
    ``skipped``); the caller must hold the key (a wrap at that epoch).
    """
    kind, ref_id = parse(space)
    epoch = verify.integer(body.get("epoch"), "epoch", low=1, high=999_999_999)
    wraps = verify.obj(body.get("wraps"), "wraps")
    if len(wraps) > MAX_WRAPS:
        raise fail(413, "too_large", "wraps")
    members, public = resolve(ready(conn), kind, ref_id)
    sync(conn, space, members=members, public=public)
    outbox = Outbox()
    with write(conn) as rows:
        plan = _plan(rows, space, kind, ref_id, members, public)
        if caller not in plan.members:
            raise fail(403, "not_member", space)
        if store.account(rows, caller) is None:
            raise fail(409, "not_on")
        _caller_device(rows, caller, device_id)
        if not plan.e2e or plan.epoch != epoch:
            raise fail(409, "stale_epoch", space, epoch=plan.epoch)
        if plan.holders.get(caller) != epoch:
            raise fail(403, "no_key", space)
        present = plan.members & plan.on
        wanted = {m for m in wraps if m in present and plan.holders.get(m) != epoch}
        checked = _check_wraps(rows, wraps, wanted)
        now = now_ms()
        for member, (gen, item) in checked.items():
            rows.execute(
                "INSERT OR REPLACE INTO e2e_wraps (space, member, epoch, gen, wrap_json, by, created_at) VALUES (?,?,?,?,?,?,?)",
                (space, member, epoch, gen, dumps(item), caller, now),
            )
            rows.execute("DELETE FROM e2e_grants WHERE space = ? AND member = ?", (space, member))
        rows.execute("UPDATE e2e_spaces SET updated_at = ? WHERE space = ?", (now, space))
        outbox.add(checked.keys(), "grant", space)
    outbox.send()
    return {"space": space, "epoch": epoch, "filled": sorted(checked), "skipped": sorted(set(wraps) - set(checked))}


def grants_for(conn: Any, username: str) -> dict[str, Any]:
    """``GET /api/keys/grants``: the key work any of *username*'s devices can do now."""
    rows = ready(conn)
    empty: dict[str, Any] = {"grants": [], "ready": [], "rotate": []}
    if store.account(rows, username) is None:
        return empty
    known = set(_kinds)
    grants: dict[str, dict[str, Any]] = {}
    for row in rows.execute(
        "SELECT g.space, s.epoch, g.member FROM e2e_grants g "
        "JOIN e2e_spaces s ON s.space = g.space AND s.state = 'e2e' "
        "JOIN e2e_wraps w ON w.space = g.space AND w.member = ? AND w.epoch = s.epoch "
        "ORDER BY g.space, g.member",
        (username,),
    ):
        item = grants.setdefault(str(row["space"]), {"space": str(row["space"]), "epoch": int(row["epoch"]), "members": []})
        item["members"].append(str(row["member"]))
    ready_items = [
        {"space": str(row["space"]), "kind": str(row["kind"])}
        for row in rows.execute(
            "SELECT s.space, s.kind FROM e2e_spaces s JOIN e2e_space_members m ON m.space = s.space AND m.member = ? "
            "WHERE s.state = 'plain' AND s.ready = 1 ORDER BY s.space",
            (username,),
        )
        if str(row["kind"]) in known
    ]
    rotate = [
        str(row["space"])
        for row in rows.execute(
            "SELECT s.space, s.kind FROM e2e_spaces s JOIN e2e_space_members m ON m.space = s.space AND m.member = ? "
            "WHERE s.state = 'e2e' AND s.rotate_needed = 1 ORDER BY s.space",
            (username,),
        )
        if str(row["kind"]) in known
    ]
    return {"grants": list(grants.values()), "ready": ready_items, "rotate": rotate}


def mark_rotate(rows: Rows, username: str, outbox: Outbox) -> list[str]:
    """Mark every end-to-end space *username* is in (or holds a key of) ``rotate_needed``. Inside a write."""
    spaces = sorted(
        {str(r["space"]) for r in rows.execute(
            "SELECT s.space FROM e2e_spaces s WHERE s.state = 'e2e' AND (s.space IN "
            "(SELECT space FROM e2e_space_members WHERE member = ?) OR s.space IN (SELECT space FROM e2e_wraps WHERE member = ?))",
            (username, username),
        )}
    )
    now = now_ms()
    for space in spaces:
        rows.execute("UPDATE e2e_spaces SET rotate_needed = 1, updated_at = ? WHERE space = ?", (now, space))
    if len(spaces) > 20:
        people = {str(r["member"]) for r in rows.execute(
            f"SELECT DISTINCT member FROM e2e_space_members WHERE space IN ({','.join('?' for _ in spaces)})", spaces  # noqa: S608
        )}
        outbox.add(store.on_users(rows, people), "rotate")
    else:
        for space in spaces:
            people = {str(r["member"]) for r in rows.execute("SELECT member FROM e2e_space_members WHERE space = ?", (space,))}
            outbox.add(store.on_users(rows, people), "rotate", space)
    return spaces


def _self_members(_conn: Any, ref_id: str) -> set[str]:
    return {ref_id} if ref_id else set()


register_space_kind("self", _self_members)
