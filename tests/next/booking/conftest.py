"""Fixtures: a fresh Aird database per test, booking's outside services faked, a fixed clock."""

from __future__ import annotations

import pytest

from aird.next.booking import db, service
from tests.next.booking import fakes


@pytest.fixture
def booking_db(tmp_path, monkeypatch):
    """A new database file with Aird's, Meet's and booking's tables, used as Aird's database."""
    import aird.constants as constants

    path = str(tmp_path / "aird.sqlite3")
    fakes.prepare_database(path)
    monkeypatch.setattr(constants, "DB_PATH", path)
    monkeypatch.setenv("AIRD_COOKIE_SECRET", fakes.SECRET)
    return path


@pytest.fixture
def world(booking_db):
    """Booking's services, all fakes, at :data:`fakes.NOW`."""
    made = fakes.make_world()
    service.use(made.services)
    yield made
    service.use(None)


@pytest.fixture
def conn(booking_db):
    with db.session() as connection:
        yield connection
