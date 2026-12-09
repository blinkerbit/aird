"""Finish AirD invite signup after OTP verification."""

from __future__ import annotations

import logging

from aird.core.authentik_directory import AuthentikError, client_from_conn
from aird.core.directory_users import create_linked_user
from aird.db.invites import normalize_email, set_user_email, username_taken, valid_username
from aird.db.invites_aird import finish_enrolled, get_aird_invite
from aird.db.quota import set_user_quota
from aird.db.users import delete_user
from aird.email.invite_letters import ESTATE_QUOTA_BYTES, welcome_letter
from aird.mail import provision
from aird.mail.settings import mail_domain
from aird.mail.send import send_system
from aird.mail.stalwart import StalwartError, client_from_env

logger = logging.getLogger(__name__)

GENDERS = ("", "female", "male", "other")


def clean_gender(value: str) -> str | None:
    gender = (value or "").strip().lower()
    if gender not in GENDERS:
        return None
    return gender


def signup_field_error(
    *,
    email: str,
    invite_email: str,
    password: str,
    password_confirm: str,
    gender: str,
) -> str | None:
    typed = normalize_email(email)
    if not typed:
        return "Enter your email"
    if typed != normalize_email(invite_email):
        return "Use the email this invite was sent to"
    if password != password_confirm:
        return "Passwords do not match"
    if clean_gender(gender) is None:
        return "Choose female, male, other, or leave gender blank"
    return None


def _aird_group_pk(groups: list[dict]) -> str | None:
    for item in groups:
        if str(item.get("name") or "").strip().lower() == "aird":
            return str(item.get("pk") or "")
    return None


def complete_signup(
    conn,
    invite_id: int,
    *,
    username: str,
    password: str,
    first_name: str,
    last_name: str,
) -> str | None:
    invite = get_aird_invite(conn, invite_id)
    if invite is None or invite["status"] != "otp_ok":
        return "This invite is not ready for sign-up"
    email = normalize_email(invite["email"])
    name = " ".join(x for x in (first_name.strip(), last_name.strip()) if x).strip()
    if not valid_username(username):
        return "Username can only contain letters, numbers, underscores, and hyphens"
    if username_taken(conn, username):
        return "That username is already taken"
    try:
        client = client_from_conn(conn)
    except AuthentikError as exc:
        return str(exc)
    groups = client.list_groups()
    chosen = []
    aird_pk = _aird_group_pk(groups)
    if invite.get("estate") and aird_pk:
        chosen.append(aird_pk)
    created = None
    try:
        created, _token = create_linked_user(
            conn,
            client,
            username=username,
            password=password,
            role="user",
            name=name or username,
            email=email,
            is_active=True,
            path="users",
            user_type="internal",
            groups=chosen,
            roles=[],
            attributes_raw="{}",
            confirm_superuser=False,
            known_groups=groups,
            known_roles=client.list_roles(),
        )
    except (AuthentikError, ValueError) as exc:
        return str(exc)
    if invite.get("estate"):
        try:
            set_user_quota(conn, username, ESTATE_QUOTA_BYTES)
        except Exception:
            logger.warning("Quota was not set for %s", username, exc_info=True)
        try:
            from aird.mail import store

            provision.provision_user(conn, username, password)
            if store.mailbox_row(conn, username) is None:
                raise StalwartError("mailbox was not created")
        except (StalwartError, Exception):
            if created and created.get("id"):
                delete_user(conn, int(created["id"]))
            try:
                remote = client.get_user(username)
                if isinstance(remote, dict) and remote.get("pk"):
                    client.delete_user(int(remote["pk"]))
            except AuthentikError:
                pass
            return "Mailbox was not created"

    if not finish_enrolled(conn, invite_id, username):
        if created and created.get("id"):
            delete_user(conn, int(created["id"]))
        return "Invite was already used"

    try:
        set_user_email(conn, int(created["id"]), email)
    except ValueError:
        pass
    if name:
        with conn:
            conn.execute(
                "UPDATE users SET display_name = ? WHERE id = ?",
                (name, int(created["id"])),
            )

    subject, text, html = welcome_letter(
        first_name=first_name,
        username=username,
        estate=bool(invite.get("estate")),
        email=email,
    )
    to = f"{username}@{mail_domain()}" if invite.get("estate") else email
    send_system(to, subject, text, html_body=html)
    return None