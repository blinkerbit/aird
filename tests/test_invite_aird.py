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


def test_signup_fields_require_matching_email_and_password():
    from aird.core.invite_signup import signup_field_error

    assert signup_field_error(
        email="New@Example.com",
        invite_email="new@example.com",
        password="secret",
        password_confirm="secret",
        gender="",
    ) is None
    assert signup_field_error(
        email="other@example.com",
        invite_email="new@example.com",
        password="secret",
        password_confirm="secret",
        gender="female",
    ) == "Use the email this invite was sent to"
    assert signup_field_error(
        email="new@example.com",
        invite_email="new@example.com",
        password="secret",
        password_confirm="different",
        gender="male",
    ) == "Passwords do not match"
    # Avatars are initials drawn locally; gender plays no part.
    from aird.core.avatar import initials_svg

    assert initials_svg("Ada Lovelace", "#1d4ed8") == initials_svg("Ada Lovelace", "#1d4ed8")