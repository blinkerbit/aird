"""AirD-hosted invite links."""

import sqlite3

import pytest

from aird.db.invites_aird import (
    finish_enrolled,
    get_invite_by_token,
    hash_invite_token,
    insert_aird_invite,
    mark_opened,
    mark_otp_verified,
    store_otp,
)
from aird.db.schema import init_db
from aird.mail.otp import new_code


@pytest.fixture()
def conn(tmp_path):
    db = sqlite3.connect(tmp_path / "aird.sqlite3")
    init_db(db)
    yield db
    db.close()


def test_aird_invite_token_flow(conn):
    row = insert_aird_invite(conn, "new@example.com", "admin", estate=True)
    assert row is not None
    token = row["_plain_token"]
    assert get_invite_by_token(conn, token) is not None
    mark_opened(conn, int(row["id"]))
    store_otp(conn, int(row["id"]), new_code())
    assert mark_otp_verified(conn, int(row["id"]))
    assert finish_enrolled(conn, int(row["id"]), "newuser")
    assert get_invite_by_token(conn, token) is None


def test_token_hash_stable():
    t = "abc"
    assert hash_invite_token(t) == hash_invite_token(t)