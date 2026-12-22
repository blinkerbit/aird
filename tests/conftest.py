"""
Pytest configuration and shared fixtures for aird tests.
"""

import asyncio

import pytest
import tempfile
import shutil
import os
import sqlite3
from unittest.mock import MagicMock

import aird.mail.settings as _mail_settings

# Tests must never read the server's own mail settings (/opt/aird-home/mail.env):
# that file holds the live Stalwart token and SMTP login, so a test could reach
# the real mail server or send real email.
_mail_settings._MAIL_ENV_LOADED = True
# The domain the tests' addresses are written with (without it, mail_domain() falls back to
# AIRD_PUBLIC_BASE_URL's domain, else localhost).
os.environ.setdefault("AIRD_MAIL_DOMAIN", "example.net")


@pytest.fixture
def temp_dir():
    """Create a temporary directory for testing"""
    temp_path = tempfile.mkdtemp()
    yield temp_path
    shutil.rmtree(temp_path, ignore_errors=True)


@pytest.fixture
def test_db():
    """Create a temporary SQLite database for testing"""
    conn = sqlite3.connect(":memory:")
    yield conn
    conn.close()


@pytest.fixture(autouse=True)
def reset_feature_flags():
    """Reset feature flags to default state before each test"""
    pass


@pytest.fixture
def mock_tornado_app():
    """Mock Tornado application for handler testing"""
    from tests.handler_helpers import _default_services

    app = MagicMock()
    app.settings = {
        "cookie_secret": "test_secret_key_for_testing",
        "template_path": "templates",
        "debug": False,
        "login_url": "/login",
        "ldap_server": None,
        "services": _default_services(),
    }
    return app


@pytest.fixture
def mock_tornado_request():
    """Mock Tornado request for handler testing"""
    request = MagicMock()
    request.method = "GET"
    request.path = "/"
    request.body = b""
    request.headers = {}
    request.arguments = {}
    request.files = {}
    request.host = "localhost:8000"
    request.protocol = "http"
    request.connection = MagicMock()
    request.connection.context = MagicMock()
    return request


# Pytest configuration
def pytest_configure(config):
    """Configure pytest with custom markers"""
    # Ensure event loop exists before Tornado imports (ioloop calls get_event_loop())
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)

    config.addinivalue_line("markers", "unit: Unit tests")
    config.addinivalue_line("markers", "integration: Integration tests")
    config.addinivalue_line("markers", "slow: Slow tests")
    config.addinivalue_line("markers", "database: Database tests")
    config.addinivalue_line("markers", "security: Security tests")
    config.addinivalue_line("markers", "asyncio: Async tests")


@pytest.fixture(autouse=True)
def reset_login_rate_limit():
    """Reset the global login rate limit counter before each test."""
    try:
        from aird.handlers.auth_handlers import _LOGIN_ATTEMPTS

        _LOGIN_ATTEMPTS.clear()
    except ImportError:
        pass
    yield
