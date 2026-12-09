"""Extra mailboxes an admin assigns, and each person's one own mailbox."""

import sqlite3
from unittest.mock import patch

import pytest

from aird.mail import shared, store
from aird.mail.schema import ensure_mail_schema


class FakeStalwart:
    """Enough of the Stalwart management API for shared mailboxes."""

    def __init__(self):
        self.calls = []
        self.taken = set()
        self.accounts = {
            "u-ada": {"id": "u-ada", "@type": "User", "name": "ada", "emailAddress": "ada@aird.test", "memberGroupIds": {}},
            "u-bob": {"id": "u-bob", "@type": "User", "name": "bob", "emailAddress": "bob@aird.test", "memberGroupIds": {}},
        }
        self.fail_member = False

    def domain_id(self, name=None):
        return "d1"

    def address_in_use(self, address):
        return address in self.taken or any(item["emailAddress"] == address for item in self.accounts.values())

    def create_group(self, local, domain_id, name):
        group_id = f"g-{local}"
        self.calls.append(("create_group", local, domain_id, name))
        self.accounts[group_id] = {
            "id": group_id,
            "@type": "Group",
            "name": local,
            "emailAddress": f"{local}@aird.test",
            "memberGroupIds": None,
            "usedDiskQuota": 2048,
            "quotas": {"maxDiskQuota": 4096},
        }
        return group_id

    def set_group_member(self, account_id, group_id, member):
        from aird.mail.stalwart import StalwartError

        self.calls.append(("member", account_id, group_id, member))
        if self.fail_member:
            raise StalwartError("mailbox access was not changed")
        groups = self.accounts[account_id].get("memberGroupIds") or {}
        if member:
            groups[group_id] = True
        else:
            groups.pop(group_id, None)
        self.accounts[account_id]["memberGroupIds"] = groups

    def destroy_group(self, group_id):
        self.calls.append(("destroy", group_id))
        self.accounts.pop(group_id)

    def list_accounts(self):
        return [dict(item) for item in self.accounts.values()]


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    ensure_mail_schema(db)
    store.save_mailbox(db, "ada", "ada@aird.test", "u-ada", "")
    store.save_mailbox(db, "bob", "bob@aird.test", "u-bob", "")
    return db


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.test")
    client = FakeStalwart()
    monkeypatch.setattr("aird.mail.shared.client_from_env", lambda: client)
    monkeypatch.setattr("aird.mail.shared.stalwart_configured", lambda: True)
    monkeypatch.setattr("aird.core.authentik_directory.directory_enabled", lambda _conn: False)
    return client


def test_address_must_be_a_plain_name_at_the_mail_domain(fake):
    assert shared.normalize_address(" Support ") == "support@aird.test"
    assert shared.normalize_address("support@aird.test") == "support@aird.test"
    for bad in ("support@other.test", "", "-x", "a..b", "a b", "x" * 65):
        with pytest.raises(shared.SharedMailboxError):
            shared.normalize_address(bad)


def test_create_adds_a_group_and_the_chosen_people(conn, fake):
    result = shared.create_shared(conn, "support", " Help  desk ", actor="boss", members=["ada", "bob", "ada"])
    assert result == {"address": "support@aird.test", "failed": []}
    assert ("create_group", "support", "d1", "Help desk") in fake.calls
    assert fake.accounts["u-ada"]["memberGroupIds"] == {"g-support": True}
    assert fake.accounts["u-bob"]["memberGroupIds"] == {"g-support": True}
    box = shared.get_shared(conn, "support@aird.test")
    assert box["stalwart_id"] == "g-support"
    assert box["name"] == "Help desk"
    assert box["created_by"] == "boss"
    assert [member["username"] for member in box["members"]] == ["ada", "bob"]
    assert shared.shared_for_user(conn, "ada") == [{"address": "support@aird.test", "name": "Help desk"}]
    assert shared.shared_for_user(conn, "carol") == []


def test_create_reports_people_without_a_mailbox(conn, fake):
    result = shared.create_shared(conn, "sales", "Sales", actor="boss", members=["ada", "carol"])
    assert result["failed"] == ["carol: carol has no mailbox of their own yet"]
    assert [member["username"] for member in shared.get_shared(conn, "sales@aird.test")["members"]] == ["ada"]


@pytest.mark.parametrize("name", ["admin", "noreply", "postmaster-but-taken"])
def test_create_refuses_system_and_used_addresses(conn, fake, name):
    fake.taken.add("postmaster-but-taken@aird.test")
    with pytest.raises(shared.SharedMailboxError):
        shared.create_shared(conn, name, "", actor="boss")
    assert not [call for call in fake.calls if call[0] == "create_group"]


def test_create_refuses_a_persons_mailbox_or_username(conn, fake, monkeypatch):
    with pytest.raises(shared.SharedMailboxError, match="in use"):
        shared.create_shared(conn, "ada", "", actor="boss")
    monkeypatch.setattr(
        "aird.db.users.get_user_by_username", lambda _conn, name: {"username": name} if name == "carol" else None
    )
    with pytest.raises(shared.SharedMailboxError, match="username"):
        shared.create_shared(conn, "carol", "", actor="boss")


def test_create_refuses_an_authentik_username(conn, fake, monkeypatch):
    class Directory:
        def get_user(self, username):
            return {"pk": 7, "username": username} if username == "dave" else None

    monkeypatch.setattr("aird.core.authentik_directory.directory_enabled", lambda _conn: True)
    monkeypatch.setattr("aird.core.authentik_directory.client_from_conn", lambda _conn: Directory())
    with pytest.raises(shared.SharedMailboxError, match="Authentik"):
        shared.create_shared(conn, "dave", "", actor="boss")
    assert shared.create_shared(conn, "desk", "", actor="boss")["address"] == "desk@aird.test"


def test_create_undoes_the_group_when_it_cannot_be_saved(fake):
    real = sqlite3.connect(":memory:")
    ensure_mail_schema(real)

    class Failing:
        def __getattr__(self, name):
            return getattr(real, name)

        def execute(self, sql, *args):
            if sql.startswith("INSERT INTO shared_mailboxes"):
                raise sqlite3.OperationalError("disk full")
            return real.execute(sql, *args)

    with pytest.raises(shared.SharedMailboxError, match="removed again"):
        shared.create_shared(Failing(), "support", "", actor="boss")
    assert ("destroy", "g-support") in fake.calls
    assert "g-support" not in fake.accounts


def test_add_is_repeatable_and_remove_takes_access_away(conn, fake):
    shared.create_shared(conn, "support", "", actor="boss")
    shared.add_member(conn, "support@aird.test", "ada", actor="boss")
    shared.add_member(conn, "support@aird.test", "ada", actor="boss")
    assert len(shared.get_shared(conn, "support@aird.test")["members"]) == 1
    assert fake.calls.count(("member", "u-ada", "g-support", True)) == 2
    shared.remove_member(conn, "support@aird.test", "ada", actor="boss")
    assert fake.accounts["u-ada"]["memberGroupIds"] == {}
    assert shared.get_shared(conn, "support@aird.test")["members"] == []


def test_add_keeps_the_record_unchanged_when_the_server_refuses(conn, fake):
    shared.create_shared(conn, "support", "", actor="boss")
    fake.fail_member = True
    with pytest.raises(shared.SharedMailboxError, match="did not add"):
        shared.add_member(conn, "support@aird.test", "ada", actor="boss")
    assert shared.get_shared(conn, "support@aird.test")["members"] == []


def test_delete_needs_the_typed_address_and_removes_every_member_first(conn, fake):
    shared.create_shared(conn, "support", "", actor="boss", members=["ada"])
    # Someone was added outside Aird; Stalwart would refuse the delete.
    fake.accounts["u-bob"]["memberGroupIds"] = {"g-support": True}
    with pytest.raises(shared.SharedMailboxError, match="Type support@aird.test"):
        shared.delete_shared(conn, "support@aird.test", "support", actor="boss")
    assert "g-support" in fake.accounts
    shared.delete_shared(conn, "support@aird.test", " SUPPORT@aird.test ", actor="boss")
    order = [call for call in fake.calls if call[0] in ("member", "destroy")][-3:]
    assert ("member", "u-ada", "g-support", False) in order
    assert ("member", "u-bob", "g-support", False) in order
    assert order[-1] == ("destroy", "g-support")
    assert shared.get_shared(conn, "support@aird.test") is None
    assert shared.shared_for_user(conn, "ada") == []


def test_delete_clears_the_record_when_the_server_lost_the_group(conn, fake):
    shared.create_shared(conn, "support", "", actor="boss")
    fake.accounts.pop("g-support")
    shared.delete_shared(conn, "support@aird.test", "support@aird.test", actor="boss")
    assert ("destroy", "g-support") not in fake.calls
    assert shared.list_shared(conn) == []


def test_overview_shows_size_access_and_who_can_be_added(conn, fake):
    shared.create_shared(conn, "support", "Support", actor="boss", members=["ada", "bob"])
    fake.accounts["u-bob"]["memberGroupIds"] = {}
    data = shared.overview(conn)
    box = data["shared"][0]
    assert box["usage"] == "2.0 KB of 4.0 KB"
    assert box["missing"] is False
    states = {member["username"]: member["state"] for member in box["members"]}
    assert states == {"ada": "ok", "bob": "not-on-server"}
    assert box["members"][0]["mailbox"] == "ada@aird.test"
    assert box["candidates"] == []
    assert [person["username"] for person in data["people"]] == ["ada", "bob"]
    fake.accounts.pop("g-support")
    assert shared.overview(conn)["shared"][0]["missing"] is True


def test_overview_says_when_the_mail_server_did_not_answer(conn, fake, monkeypatch):
    from aird.mail.stalwart import StalwartError

    shared.create_shared(conn, "support", "", actor="boss", members=["ada"])

    def down():
        raise StalwartError("mail server could not be reached")

    monkeypatch.setattr(fake, "list_accounts", down)
    data = shared.overview(conn)
    assert "did not answer" in data["error"]
    box = data["shared"][0]
    assert box["missing"] is False and box["usage"] == ""
    assert box["members"][0]["state"] == "unknown"


def test_forget_user_drops_their_access(conn, fake):
    shared.create_shared(conn, "support", "", actor="boss", members=["ada"])
    shared.forget_user(conn, "ada")
    assert shared.shared_for_user(conn, "ada") == []


# ---- each person's own mailbox -------------------------------------------------


class FakeProvisioner:
    def __init__(self):
        self.calls = []

    def domain_id(self, name=None):
        return "d1"

    def ensure_user(self, local, domain_id, password):
        self.calls.append(("ensure_user", local))
        return "u-new"

    def ensure_oidc_user(self, local, domain_id):
        self.calls.append(("ensure_oidc_user", local))
        return "u-new"

    def create_app_password(self, account_id, description):
        return "secret"

    def set_password(self, account_id, password):
        self.calls.append(("set_password", account_id))
        return True

    def destroy_account(self, account_id):
        self.calls.append(("destroy_account", account_id))


@pytest.fixture
def provisioner(monkeypatch):
    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.test")
    monkeypatch.setenv("AIRD_MAIL_SECRET", "mail-secret-value-32b")
    client = FakeProvisioner()
    published = []
    monkeypatch.setattr("aird.mail.provision.client_from_env", lambda: client)
    monkeypatch.setattr("aird.mail.provision.stalwart_configured", lambda: True)
    monkeypatch.setattr(
        "aird.mail.authentik_mailbox.publish", lambda _conn, username, address: published.append((username, address)) or True
    )
    client.published = published
    return client


def test_a_recorded_mailbox_is_never_replaced_from_the_username(provisioner):
    from aird.mail import provision

    db = sqlite3.connect(":memory:")
    store.save_mailbox(db, "test", "vis@aird.test", "u-vis", "")
    provision.provision_user(db, "test", "pw")
    provision.ensure_oidc_mailbox(db, "test")
    assert provisioner.calls == []
    assert store.mailbox_row(db, "test")["address"] == "vis@aird.test"
    provision.sync_password(db, "test", "new-pw")
    assert provisioner.calls == [("set_password", "u-vis")]


def test_a_new_person_gets_one_mailbox_and_authentik_is_told(provisioner):
    from aird.mail import provision

    db = sqlite3.connect(":memory:")
    provision.ensure_oidc_mailbox(db, "ada")
    provision.ensure_oidc_mailbox(db, "ada")
    assert provisioner.calls == [("ensure_oidc_user", "ada")]
    assert store.mailbox_row(db, "ada")["address"] == "ada@aird.test"
    assert provisioner.published == [("ada", "ada@aird.test")]


def test_removing_a_person_removes_their_mailbox_access_and_sign_in(provisioner, fake, conn):
    from aird.mail import provision

    shared.create_shared(conn, "support", "", actor="boss", members=["ada"])
    provision.deprovision_user(conn, "ada")
    assert ("destroy_account", "u-ada") in provisioner.calls
    assert store.mailbox_row(conn, "ada") is None
    assert shared.shared_for_user(conn, "ada") == []
    assert provisioner.published == [("ada", "")]


# ---- Authentik attribute -------------------------------------------------------------


class Directory:
    def __init__(self, attributes):
        self.user = {"pk": 9, "username": "vis", "attributes": attributes}
        self.updates = []

    def get_user(self, username):
        return dict(self.user) if username == "vis" else None

    def update_user(self, pk, body):
        self.updates.append((pk, body))


def _directory(monkeypatch, directory):
    monkeypatch.setattr("aird.core.authentik_directory.directory_enabled", lambda _conn: True)
    monkeypatch.setattr("aird.core.authentik_directory.client_from_conn", lambda _conn: directory)
    monkeypatch.setattr(
        "aird.db.users.get_user_by_username",
        lambda _conn, name: {"username": name, "authentik_username": "vis"} if name == "test" else None,
    )


def test_publish_sets_the_attribute_on_the_linked_authentik_user(monkeypatch):
    from aird.mail import authentik_mailbox

    directory = Directory({"avatar": "https://x/a.png"})
    _directory(monkeypatch, directory)
    assert authentik_mailbox.publish(object(), "test", "Vis@aird.test")
    assert directory.updates == [(9, {"attributes": {"avatar": "https://x/a.png", "aird_mailbox": "vis@aird.test"}})]


def test_publish_skips_unchanged_and_clears_on_removal(monkeypatch):
    from aird.mail import authentik_mailbox

    directory = Directory({"aird_mailbox": "vis@aird.test", "avatar": "a"})
    _directory(monkeypatch, directory)
    assert authentik_mailbox.publish(object(), "test", "vis@aird.test")
    assert directory.updates == []
    assert authentik_mailbox.publish(object(), "test", "")
    assert directory.updates == [(9, {"attributes": {"avatar": "a"}})]


def test_publish_reports_a_missing_authentik_user(monkeypatch):
    from aird.mail import authentik_mailbox

    _directory(monkeypatch, Directory({}))
    assert authentik_mailbox.publish(object(), "nobody", "nobody@aird.test") is False


def test_backfill_publishes_every_recorded_mailbox(monkeypatch):
    from aird.mail import authentik_mailbox

    db = sqlite3.connect(":memory:")
    store.save_mailbox(db, "test", "vis@aird.test", "u-vis", "")
    store.save_mailbox(db, "ghost", "ghost@aird.test", "", "")
    seen = []
    monkeypatch.setattr(authentik_mailbox, "publish", lambda _conn, username, address: seen.append((username, address)) or True)
    assert authentik_mailbox.backfill(db) == {"set": 1, "failed": 0}
    assert seen == [("test", "vis@aird.test")]


# ---- who owns which address -------------------------------------------------------------


def test_profile_and_feed_use_the_recorded_address(monkeypatch):
    from aird.mail.calendar import feed_ics
    from aird.mail.profile import profile_context

    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.test")
    db = sqlite3.connect(":memory:")
    ensure_mail_schema(db)
    store.save_mailbox(db, "test", "vis@aird.test", "u-vis", "")
    db.execute(
        "INSERT INTO shared_mailboxes (address, stalwart_id, name, created_at) VALUES ('desk@aird.test', 'g1', 'Desk', 'now')"
    )
    db.execute(
        "INSERT INTO shared_mailbox_members (address, username, added_at) VALUES ('desk@aird.test', 'test', 'now')"
    )
    db.commit()
    with patch("aird.mail.profile.public_base_url", return_value="https://aird.test"):
        context = profile_context(db, "test")
    assert context["address"] == "vis@aird.test"
    assert context["login_name"] == "vis@aird.test"
    assert context["shared_mailboxes"] == [{"address": "desk@aird.test", "name": "Desk"}]
    assert "X-WR-CALNAME:vis@aird.test" in feed_ics(db, "test")


def test_invite_names_cannot_take_a_shared_or_alias_address(monkeypatch):
    from aird.core import invite_provision

    monkeypatch.setenv("AIRD_MAIL_DOMAIN", "aird.test")

    class Client:
        def address_in_use(self, address):
            return address == "desk@aird.test"

    monkeypatch.setattr("aird.mail.settings.stalwart_configured", lambda: True)
    monkeypatch.setattr("aird.mail.stalwart.client_from_env", lambda: Client())
    assert invite_provision._mailbox_exists("desk") is True
    assert invite_provision._mailbox_exists("free") is False


# ---- admin page --------------------------------------------------------------------------


def _handler(app, request, args):
    from tests.handler_helpers import authenticate

    from aird.handlers.admin_mailbox_handlers import AdminMailboxesHandler

    handler = AdminMailboxesHandler(app, request)
    authenticate(handler, username="boss")
    handler.get_argument = lambda name, default="": args.get(name, default) if not isinstance(args.get(name), list) else args[name][0]
    handler.get_arguments = lambda name: list(args.get(name, [])) if isinstance(args.get(name), list) else ([args[name]] if name in args else [])
    return handler


def test_admin_page_needs_an_admin(mock_tornado_app, mock_tornado_request):
    handler = _handler(mock_tornado_app, mock_tornado_request, {})
    with patch.object(handler, "is_admin_user", return_value=False):
        handler.post()
    handler.set_status.assert_called_with(403)
    handler.redirect.assert_not_called()


def test_admin_create_redirects_with_the_result(mock_tornado_app, mock_tornado_request, conn, fake):
    from tests.handler_helpers import patch_db_conn

    args = {"action": "create", "local": "support", "name": "Support", "member": ["ada", "carol"]}
    handler = _handler(mock_tornado_app, mock_tornado_request, args)
    with patch.object(handler, "is_admin_user", return_value=True), patch_db_conn(conn), patch.object(handler, "audit") as audit:
        handler.post()
    audit.assert_called_once()
    target = handler.redirect.call_args[0][0]
    assert target.startswith("/admin/mailboxes?notice=Created+support%40aird.test.")
    assert "error=Not+given+access%3A+carol" in target
    assert target.endswith("#mb-support")


def test_admin_create_error_keeps_what_was_typed(mock_tornado_app, mock_tornado_request, conn, fake):
    from tests.handler_helpers import patch_db_conn

    handler = _handler(mock_tornado_app, mock_tornado_request, {"action": "create", "local": "admin", "name": "Boss"})
    with patch.object(handler, "is_admin_user", return_value=True), patch_db_conn(conn):
        handler.post()
    target = handler.redirect.call_args[0][0]
    assert "error=admin%40aird.test+is+kept+for+the+system" in target
    assert "local=admin" in target and "name=Boss" in target


def test_admin_page_renders_the_overview(mock_tornado_app, mock_tornado_request, conn, fake):
    from tests.handler_helpers import patch_db_conn

    shared.create_shared(conn, "support", "Support", actor="boss", members=["ada"])
    handler = _handler(mock_tornado_app, mock_tornado_request, {"notice": "Done"})
    with patch.object(handler, "is_admin_user", return_value=True), patch_db_conn(conn):
        handler.get()
    name, kwargs = handler.render.call_args[0][0], handler.render.call_args[1]
    assert name == "admin_mailboxes.html"
    assert kwargs["notice"] == "Done"
    assert kwargs["shared"][0]["address"] == "support@aird.test"
    assert kwargs["anchor"]("support@aird.test") == "mb-support"


def test_admin_template_renders(conn, fake, tmp_path):
    """Compile and render the page with the real include files."""
    from pathlib import Path

    import tornado.template

    from aird.handlers.admin_mailbox_handlers import _anchor

    shared.create_shared(conn, "support", "Sales & Support", actor="boss", members=["ada"])
    data = shared.overview(conn)
    templates = Path(__file__).resolve().parents[1] / "aird" / "templates"
    loader = tornado.template.Loader(str(templates))
    source = (templates / "admin_mailboxes.html").read_text(encoding="utf-8")
    # Render the page body without the shared site chrome.
    for include in ("{% include '_theme_early.html' %}", "{% include '_app_nav_header.html' %}"):
        source = source.replace(include, "")
    page = tornado.template.Template(source, name="admin_mailboxes.html", loader=loader).generate(
        static_url=lambda path: "/static/" + path,
        xsrf_form_html=lambda: '<input type="hidden" name="_xsrf" value="x">',
        csp_nonce="n",
        ldap_enabled=False,
        shared=data["shared"],
        people=data["people"],
        configured=True,
        domain="aird.test",
        status_error="",
        notice="Created <b>",
        error="",
        focus="support@aird.test",
        form_local="",
        form_name="",
        anchor=_anchor,
    ).decode()
    assert 'id="mb-support"' in page and 'data-focus="true"' in page
    assert "Sales &amp; Support" in page
    assert "Created &lt;b&gt;" in page
    assert 'data-confirm-for="support@aird.test"' in page
    assert 'href="/admin/mailboxes"' in page
