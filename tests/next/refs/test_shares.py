"""Shared copies: who may make them, the snapshot kept, storage charged to the owner, big attachments not copied."""

from __future__ import annotations

import os

import pytest

from aird.next.refs import places, registry, shares
from tests.next.refs.support import used, write_file

MB = 1024 * 1024


def mail(conn, owner="ana", target="M1"):
    return registry.mint(conn, kind="mail", target_id=target, account_id="a1", owner=owner, title="Invoice")


def chat(world, cid="c1", *members):
    world.chats[cid] = set(members or ("ana", "ben"))


def make(conn, name, **extra):
    fields = {"owner": "ana", "kind": "mail", "name": name, "place_kind": places.CHAT, "place_id": "c1",
              "snapshot": {"subject": "Invoice", "text": "Pay by Friday"}}
    fields.update(extra)
    return shares.create(conn, **fields)


def test_snapshot_keeps_known_fields_and_marks_big_attachments(conn, world):
    chat(world)
    raw = {"subject": "Invoice", "text": "Hi", "html": "<p>Hi</p>", "secret": "dropped", "from": [{"name": "A", "email": "a@x"}],
           "attachments": [{"name": "small.pdf", "size": 1000, "type": "application/pdf"},
                           {"name": "huge.mov", "size": 26 * MB, "type": "video/quicktime"}]}
    row = make(conn, mail(conn), snapshot=raw)
    snap = shares.snapshot_of(row)
    assert "secret" not in snap and snap["subject"] == "Invoice" and snap["html"] == "<p>Hi</p>"
    assert snap["attachments"][0] == {"name": "small.pdf", "size": 1000, "type": "application/pdf"}
    assert snap["attachments"][1]["ownerOnly"] is True, "over 25 MB: only the owner opens it, never copied"


def test_the_owner_pays_for_the_copy_and_gets_it_back(conn, world):
    chat(world)
    row = make(conn, mail(conn))
    assert row["bytes"] > 0 and used(conn, "ana") == row["bytes"] and used(conn, "ben") == 0
    shares.delete(conn, shares.get(conn, row["id"]))
    assert used(conn, "ana") == 0


def test_attachments_are_stored_under_the_owners_space_and_served(conn, world):
    chat(world)
    row = make(conn, mail(conn), snapshot={"subject": "S", "attachments": [
        {"name": "a.pdf", "size": 4, "type": "application/pdf"}, {"name": "big.iso", "size": 30 * MB, "type": "application/x-iso"}]})
    before = used(conn, "ana")
    entry = shares.store_file(conn, row, 0, b"%PDF")
    assert entry["stored"] is True and entry["size"] == 4
    row = shares.get(conn, row["id"])
    assert used(conn, "ana") == before + 4 and row["bytes"] == before + 4
    path, kind, filename = shares.file_to_serve(row, 0, "ben")
    assert open(path, "rb").read() == b"%PDF" and kind == "application/pdf" and filename == "a.pdf"
    from aird.core.user_storage import user_home_for_username

    assert os.path.realpath(path).startswith(os.path.realpath(user_home_for_username("ana")))
    assert f"{shares.FOLDER}" in path
    with pytest.raises(shares.ShareError) as problem:
        shares.store_file(conn, row, 1, b"x")
    assert problem.value.status == 413
    assert shares.file_to_serve(row, 1, "ben") is None
    # replacing a stored file charges only the difference
    shares.store_file(conn, shares.get(conn, row["id"]), 0, b"%PDF-1.7")
    assert used(conn, "ana") == before + 8
    folder = os.path.dirname(path)
    shares.delete(conn, shares.get(conn, row["id"]))
    assert not os.path.exists(folder) and used(conn, "ana") == 0


def test_files_over_25_mb_are_refused(conn, world):
    chat(world)
    row = make(conn, mail(conn), snapshot={"subject": "S", "attachments": [{"name": "a", "size": 1, "type": "x/y"}]})
    with pytest.raises(shares.ShareError) as problem:
        shares.store_file(conn, row, 0, b"x" * (shares.MAX_COPY_BYTES + 1))
    assert problem.value.status == 413


def test_quota_full_refuses_the_copy(conn, world):
    chat(world)
    conn.execute("UPDATE users SET quota_bytes = 10, used_bytes = 0 WHERE username = 'ana'")
    conn.commit()
    with pytest.raises(shares.ShareError) as problem:
        make(conn, mail(conn))
    assert (problem.value.status, problem.value.code) == (413, "quota_exceeded")
    assert conn.execute("SELECT COUNT(*) FROM ref_shares").fetchone()[0] == 0


def test_only_the_owner_shares_and_only_with_places_they_are_in(conn, world):
    chat(world, "c1", "ana", "ben")
    chat(world, "c9", "ben", "cleo")
    name = mail(conn)
    with pytest.raises(shares.ShareError) as problem:
        make(conn, name, owner="ben")
    assert problem.value.status == 404
    with pytest.raises(shares.ShareError) as problem:
        make(conn, name, place_id="c9")
    assert problem.value.status == 403
    with pytest.raises(shares.ShareError) as problem:
        make(conn, "no-such-mail-ab12")
    assert problem.value.status == 404


def test_same_item_and_place_is_one_share(conn, world):
    chat(world)
    name = mail(conn)
    first = make(conn, name, place_id="c1/m1")
    again = make(conn, name, place_id="c1/m2", snapshot=None)
    assert first["id"] == again["id"]


def test_first_share_needs_a_snapshot(conn, world):
    chat(world)
    with pytest.raises(shares.ShareError) as problem:
        make(conn, mail(conn), snapshot=None)
    assert (problem.value.status, problem.value.detail) == (409, "snapshot_needed")


def test_snapshot_too_large(conn, world):
    chat(world)
    with pytest.raises(shares.ShareError) as problem:
        # each field is cut to its limit in characters; the whole is limited in bytes
        make(conn, mail(conn), snapshot={"subject": "x", "html": "\u00e9" * int(1.5 * MB), "text": "b" * MB})
    assert problem.value.status == 413


def test_file_share_is_a_pointer_not_a_copy(conn, world):
    chat(world)
    write_file(world, "ana", "Docs/q3.pdf", b"%PDF-1.4")
    name = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ana", title="q3.pdf")
    row = make(conn, name, kind="file", snapshot=None)
    assert shares.snapshot_of(row) == {"path": "Docs/q3.pdf", "name": "q3.pdf", "size": 8}
    assert row["bytes"] == 0 and used(conn, "ana") == 0
    path, kind, filename = shares.file_to_serve(row, 0, "ben")
    assert open(path, "rb").read() == b"%PDF-1.4" and kind == "application/pdf"
    assert shares.file_to_serve(row, 1, "ben") is None


def test_file_outside_the_owners_space_is_never_shared(conn, world):
    chat(world)
    for target in ("../ben/x.txt", "/etc/passwd", "Docs/../../x"):
        name = registry.mint(conn, kind="file", target_id=target, owner="ana", title="x")
        with pytest.raises(shares.ShareError):
            make(conn, name, kind="file", snapshot=None)


def test_may_see(conn, world):
    chat(world)
    row = make(conn, mail(conn))
    assert shares.may_see(conn, "ana", row) and shares.may_see(conn, "ben", row)
    assert not shares.may_see(conn, "cleo", row) and not shares.may_see(conn, "", row)
    world.chats["c1"].discard("ben")
    assert not shares.may_see(conn, "ben", row), "leaving the chat ends the share for you"


def test_public_shape(conn, world):
    chat(world)
    row = make(conn, mail(conn))
    data = shares.public(row)
    assert set(data) == {"id", "kind", "name", "owner", "place", "createdAt", "snapshot"}
    assert data["place"] == {"kind": places.CHAT, "id": "c1"}


def test_single_user_layout_keeps_copies_per_person(conn, world, monkeypatch):
    import aird.constants as constants

    monkeypatch.setattr(constants, "MULTI_USER", False)
    rel = shares.folder_rel("ana", "sh_00000000000000000000")
    assert rel == f"{shares.FOLDER}/ana/sh_00000000000000000000"
    monkeypatch.setattr(constants, "MULTI_USER", True)
    assert shares.folder_rel("ana", "sh_00000000000000000000") == f"{shares.FOLDER}/sh_00000000000000000000"


def test_a_file_in_a_mounted_folder_is_the_owners_file(world, tmp_path, monkeypatch):
    # Files shows an admin-mounted folder as "Projects/…"; shares and chips must find it there too.
    from aird.core import browse_paths

    host = tmp_path / "projects"
    host.mkdir()
    (host / "plan.pdf").write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(browse_paths, "mounts_for_username", lambda c, u: [{"mount_name": "Projects", "host_path": str(host)}] if u == "ravi" else [])
    conn = object()
    assert shares.owner_file("ravi", "Projects/plan.pdf", conn) == str(host / "plan.pdf")
    assert shares.owner_file("ravi", "Projects/../projects/plan.pdf", conn) is None
    assert shares.owner_file("ravi", "Projects/missing.pdf", conn) is None
    # Someone without the mount: it's not their file.
    assert shares.owner_file("asha", "Projects/plan.pdf", conn) is None


def test_an_event_copy_keeps_where_it_moved_from():
    snap = shares.clean_snapshot("event", {"title": "Party", "start": "2026-12-24", "movedFrom": "2026-12-23", "allDay": True})
    assert snap["movedFrom"] == "2026-12-23" and snap["allDay"] is True
    from aird.next.refs import resolve

    assert resolve._event_live(snap) == {"start": "2026-12-24", "moved": True, "movedFrom": "2026-12-23"}
    assert resolve._event_live({**snap, "movedFrom": "2026-12-24"}) == {"start": "2026-12-24"}
