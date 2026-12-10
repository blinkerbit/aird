"""aird/mail/settings.py: only a production install falls back to the server's own mail.env.

A script run in staging or from a development copy (a linked git worktree) once
loaded the live mail settings, admin token included, through that fallback.
"""

from __future__ import annotations

import os

import pytest

from aird.mail import settings

MARK = "AIRD_TEST_MAIL_ENV_MARK"


@pytest.fixture
def server_env(monkeypatch, tmp_path):
    """A stand-in for the production server's mail.env, and a loader that hasn't run yet."""
    production = tmp_path / "opt" / "mail.env"
    production.parent.mkdir()
    production.write_text(f"{MARK}=production\n", encoding="utf-8")
    monkeypatch.setattr(settings, "PRODUCTION_MAIL_ENV", str(production))
    monkeypatch.setattr(settings, "_MAIL_ENV_LOADED", False)  # tests/conftest.py sets it
    monkeypatch.setattr("aird.constants.ROOT_DIR", str(tmp_path / "data"))
    for name in ("AIRD_MAIL_ENV", "AIRD_STAGING"):
        monkeypatch.delenv(name, raising=False)
    os.environ.pop(MARK, None)
    yield production
    os.environ.pop(MARK, None)


def development_copy(monkeypatch, yes: bool) -> None:
    monkeypatch.setattr(settings, "in_linked_worktree", lambda start=None: yes)


def test_a_production_install_reads_the_servers_mail_env(server_env, monkeypatch):
    development_copy(monkeypatch, False)
    settings.load_mail_env()
    assert os.environ.get(MARK) == "production"


def test_a_development_copy_does_not(server_env, monkeypatch):
    development_copy(monkeypatch, True)
    settings.load_mail_env()
    assert MARK not in os.environ


def test_staging_does_not(server_env, monkeypatch):
    development_copy(monkeypatch, False)
    monkeypatch.setenv("AIRD_STAGING", "1")
    settings.load_mail_env()
    assert MARK not in os.environ


def test_nor_through_the_data_root(server_env, monkeypatch):
    # --root pointing at the production data folder finds the same file.
    development_copy(monkeypatch, True)
    monkeypatch.setattr("aird.constants.ROOT_DIR", str(server_env.parent))
    settings.load_mail_env()
    assert MARK not in os.environ


def test_an_explicit_mail_env_always_applies(server_env, monkeypatch, tmp_path):
    development_copy(monkeypatch, True)
    chosen = tmp_path / "staging.env"
    chosen.write_text(f"{MARK}=chosen\n", encoding="utf-8")
    monkeypatch.setenv("AIRD_MAIL_ENV", str(chosen))
    settings.load_mail_env()
    assert os.environ.get(MARK) == "chosen"


def test_development_copies_are_told_apart_by_their_git_file(tmp_path):
    worktree = tmp_path / "aird-next"
    (worktree / "aird" / "mail").mkdir(parents=True)
    (worktree / ".git").write_text("gitdir: /home/vis/aird/.git/worktrees/aird-next\n", encoding="utf-8")
    production = tmp_path / "aird"
    (production / "aird" / "mail").mkdir(parents=True)
    (production / ".git").mkdir()
    installed = tmp_path / "site-packages"
    (installed / "aird" / "mail").mkdir(parents=True)

    assert settings.in_linked_worktree(worktree / "aird" / "mail" / "settings.py") is True
    assert settings.in_linked_worktree(production / "aird" / "mail" / "settings.py") is False
    assert settings.in_linked_worktree(installed / "aird" / "mail" / "settings.py") is False
