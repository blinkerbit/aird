"""Fixtures for the references tests (see support.py)."""

from __future__ import annotations

import pytest

from tests.next.refs.support import World


@pytest.fixture
def world():
    w = World()
    w.start()
    yield w
    w.stop()


@pytest.fixture
def conn(world):
    c = world.connect()
    yield c
    c.close()
