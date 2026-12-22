"""Minted short names: made once per owner and target, renames and moves follow, titles change."""

from __future__ import annotations

import json
import re

import pytest

from aird.next.refs import kinds, registry, shares


def test_mint_makes_a_short_name_from_the_title(conn):
    name = registry.mint(conn, kind="mail", target_id="M1", account_id="a1", owner="ana", title="Invoice for March!")
    assert re.fullmatch(r"invoice-for-march-[a-z]{3}\d{1,2}-[0-9a-f]{4}", name)
    assert kinds.valid_name("mail", name)
    row = registry.lookup(conn, "mail", name)
    assert row["target_id"] == "M1" and row["account_id"] == "a1" and row["owner"] == "ana" and row["title"] == "Invoice for March!"


def test_same_owner_and_target_keep_one_name_and_its_title_follows(conn):
    first = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ana", title="q3.pdf")
    again = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ana", title="Q3 report")
    assert again == first
    assert registry.lookup(conn, "file", first)["title"] == "Q3 report"
    other = registry.mint(conn, kind="file", target_id="Docs/q3.pdf", owner="ben", title="q3.pdf")
    assert other != first, "personal kinds are minted per owner"


def test_lines_and_groups_share_one_name_for_everyone(conn):
    line = registry.mint(conn, kind="line", target_id="item1", owner="ana", title="Buy milk")
    assert registry.mint(conn, kind="line", target_id="item1", owner="ben", title="Buy milk") == line
    group = registry.mint(conn, kind="group", target_id="chat:c1", owner="ana", title="Family")
    assert registry.mint(conn, kind="group", target_id="chat:c1", owner="", title="Family") == group
    assert registry.name_for(conn, "group", "chat:c1") == group
    assert registry.name_for(conn, "group", "chat:zzz") is None


def test_untitled_and_non_latin_titles_still_make_valid_names(conn):
    for title in ("", "समाचार", "!!!"):
        name = registry.mint(conn, kind="event", target_id=f"E-{title}", owner="ana", title=title)
        assert kinds.valid_name("event", name), name


@pytest.mark.parametrize(
    ("fields", "problem"),
    [
        ({"kind": "list", "target_id": "x", "owner": "ana"}, "kind"),
        ({"kind": "mail", "target_id": "", "owner": "ana"}, "id"),
        ({"kind": "mail", "target_id": "a\nb", "owner": "ana"}, "id"),
        ({"kind": "mail", "target_id": "x", "owner": ""}, "owner"),
    ],
)
def test_mint_refuses(conn, fields, problem):
    with pytest.raises(registry.RegistryError, match=problem):
        registry.mint(conn, title="t", **fields)


def test_lookup_of_nothing(conn):
    assert registry.lookup(conn, "mail", "nope-ab12") is None
    assert registry.lookup(conn, "mail", "") is None


def test_rename_target_moves_a_file_and_everything_under_a_folder(conn):
    a = registry.mint(conn, kind="file", target_id="Work/q3.pdf", owner="ana", title="q3.pdf")
    b = registry.mint(conn, kind="file", target_id="Work/Sub/notes.txt", owner="ana", title="notes.txt")
    c = registry.mint(conn, kind="file", target_id="Workshop/x.txt", owner="ana", title="x.txt")
    d = registry.mint(conn, kind="file", target_id="Work/q3.pdf", owner="ben", title="q3.pdf")
    conn.execute(
        "INSERT INTO ref_shares (id, kind, name, owner, place_kind, place_id, snapshot_json, created_at) VALUES (?,?,?,?,?,?,?,?)",
        ("sh_x", "file", a, "ana", "person", "ben", json.dumps({"path": "Work/q3.pdf", "name": "q3.pdf"}), 1),
    )
    conn.commit()
    assert registry.rename_target(conn, "file", "Work", "Archive/Work", owner="ana") == 2
    assert registry.lookup(conn, "file", a)["target_id"] == "Archive/Work/q3.pdf"
    assert registry.lookup(conn, "file", b)["target_id"] == "Archive/Work/Sub/notes.txt"
    assert registry.lookup(conn, "file", c)["target_id"] == "Workshop/x.txt", "a folder name's prefix is not the folder"
    assert registry.lookup(conn, "file", d)["target_id"] == "Work/q3.pdf", "someone else's path is theirs"
    assert shares.snapshot_of(shares.get(conn, "sh_x"))["path"] == "Archive/Work/q3.pdf"
    assert registry.rename_target(conn, "file", "same", "same") == 0


def test_retitle(conn):
    name = registry.mint(conn, kind="event", target_id="E1", owner="ana", title="Dentist")
    assert registry.retitle(conn, "event", "E1", "Dentist (moved)") == 1
    assert registry.lookup(conn, "event", name)["title"] == "Dentist (moved)"
    assert registry.retitle(conn, "event", "E1", "   ") == 0
    assert registry.retitle(conn, "event", "E1", "Other", owner="ben") == 0


def test_works_with_a_connection_without_row_factory(world):
    import sqlite3

    plain = sqlite3.connect(world.path)
    try:
        name = registry.mint(plain, kind="mail", target_id="M9", owner="ana", title="Hello")
        assert registry.lookup(plain, "mail", name)["target_id"] == "M9"
        assert plain.row_factory is None
    finally:
        plain.close()
