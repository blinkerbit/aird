import sqlite3

from aird.core.avatar import etag_matches, file_etag, versioned_avatar_url
from aird.mail.avatar_contact import sync_avatar_contacts
from aird.mail.jscontact import card_has_email, default_address_book, media_with_photo
from aird.mail import store


def test_versioned_avatar_url_changes_when_the_file_does(tmp_path):
    url = versioned_avatar_url("https://example.net", "Ada", 10)
    assert url == "https://example.net/api/avatar/Ada?v=10"
    path = tmp_path / "ada.jpg"
    path.write_bytes(b"abc")
    etag = file_etag(path)
    assert etag_matches(etag, etag)
    assert etag_matches(f"W/{etag}", etag)
    assert etag_matches(f"{etag}, \"other\"", etag)
    assert etag_matches("*", etag)
    assert not etag_matches("\"other\"", etag)


def test_photo_pref_wins_over_an_older_photo():
    media = media_with_photo(
        {"old": {"kind": "photo", "uri": "https://old", "pref": 0}, "note": {"kind": "sound"}},
        "https://example.net/api/avatar/ada?v=2",
        "image/jpeg",
    )
    assert media["aird"]["pref"] == 0
    assert media["aird"]["uri"].endswith("?v=2")
    assert media["old"]["pref"] == 1
    assert media["note"]["kind"] == "sound"
    assert card_has_email({"emails": {"main": {"address": "Ada@Aird.com"}}}, "ada@example.net")
    books = [
        {"id": "locked", "isDefault": True, "myRights": {"mayWrite": False}},
        {"id": "book", "isDefault": False},
    ]
    assert default_address_book(books) == "book"


def test_sync_creates_owner_card_and_patches_existing(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_SECRET", "mail-secret-value-32b")
    monkeypatch.setenv("AIRD_STALWART_URL", "https://mail.example")
    monkeypatch.setenv("AIRD_STALWART_TOKEN", "token")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    store.save_mailbox(conn, "ada", "ada@example.net", "a1", "secret-a")
    store.save_mailbox(conn, "bob", "bob@example.net", "b1", "secret-b")
    store.save_mailbox(conn, "cara", "cara@example.net", "c1", "")
    calls = []

    class Fake:
        def push_contact_photo(self, login, secret, target, name, uri, media, *, create):
            calls.append((login, secret, target, create, uri, media))

    monkeypatch.setattr("aird.mail.avatar_contact.client_from_env", lambda: Fake())
    monkeypatch.setattr("aird.mail.avatar_contact.stalwart_configured", lambda: True)
    sync_avatar_contacts(conn, "ada", "https://example.net/api/avatar/ada?v=9", "image/jpeg")
    by_login = {item[0]: item for item in calls}
    assert by_login["ada@example.net"][2:] == ("ada@example.net", True, "https://example.net/api/avatar/ada?v=9", "image/jpeg")
    assert by_login["bob@example.net"][2] == "ada@example.net"
    assert by_login["bob@example.net"][3] is False
    assert "cara@example.net" not in by_login


def test_sync_also_updates_a_mailbox_described_as_the_user(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_SECRET", "mail-secret-value-32b")
    monkeypatch.setenv("AIRD_STALWART_URL", "https://mail.example")
    monkeypatch.setenv("AIRD_STALWART_TOKEN", "token")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    store.save_mailbox(conn, "test", "test@example.net", "t1", "secret-t")
    calls = []

    class Fake:
        def accounts_for_username(self, username):
            return [("t1", "test@example.net"), ("v1", "vis@example.net")]

        def create_app_password(self, account_id, description):
            assert account_id == "v1"
            return "vis-secret"

        def push_contact_photo(self, login, secret, target, name, uri, media, *, create):
            calls.append((login, target, create))

    monkeypatch.setattr("aird.mail.avatar_contact.client_from_env", lambda: Fake())
    monkeypatch.setattr("aird.mail.avatar_contact.stalwart_configured", lambda: True)
    sync_avatar_contacts(conn, "test", "https://host-1.provider.test/api/avatar/test?v=1", "image/svg+xml")
    assert ("test@example.net", "test@example.net", True) in calls
    assert ("vis@example.net", "vis@example.net", True) in calls


def test_sync_creates_a_mailbox_secret_when_missing(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_SECRET", "mail-secret-value-32b")
    monkeypatch.setenv("AIRD_STALWART_URL", "https://mail.example")
    monkeypatch.setenv("AIRD_STALWART_TOKEN", "token")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    store.save_mailbox(conn, "ada", "ada@example.net", "a1", "")
    calls = []

    class Fake:
        def create_app_password(self, account_id, description):
            assert account_id == "a1"
            return "generated"

        def push_contact_photo(self, login, secret, target, name, uri, media, *, create):
            calls.append((login, secret, create))

    monkeypatch.setattr("aird.mail.avatar_contact.client_from_env", lambda: Fake())
    monkeypatch.setattr("aird.mail.avatar_contact.stalwart_configured", lambda: True)
    sync_avatar_contacts(conn, "ada", "https://example.net/api/avatar/ada?v=3", "image/svg+xml")
    assert calls == [("ada@example.net", "generated", True)]
    assert store.mailbox_row(conn, "ada")["service_secret"] == "generated"
