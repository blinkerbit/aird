"""Shared test and quality gate for local runs and GitHub Actions.

    nox -s js quality web tests

CI sets AIRD_CI=1 for the tests session so pytest uses the hashed lockfile
and writes coverage.xml.
"""

from __future__ import annotations

import os

import nox

nox.options.sessions = ["js", "quality", "web", "tests"]


def _npm_ci(session: nox.Session) -> None:
    if not os.path.isdir("node_modules"):
        session.run("npm", "ci", "--ignore-scripts", external=True)


@nox.session(venv_backend="none")
def js(session: nox.Session) -> None:
    """Install Node deps and run Vitest over the kept engines (tests/js)."""
    _npm_ci(session)
    session.run("npm", "run", "test:js", external=True)


@nox.session(venv_backend="none")
def quality(session: nox.Session) -> None:
    """ESLint over aird/static/js."""
    _npm_ci(session)
    session.run("npm", "run", "lint:js", external=True)


@nox.session(venv_backend="none")
def web(session: nox.Session) -> None:
    """The new web app (web/): types, lint, ownership, Vitest, then the build with its size budgets."""
    _npm_ci(session)
    session.run("npm", "run", "web:check", external=True)
    session.run("npm", "run", "web:build", external=True)


@nox.session(python="3.12")
def tests(session: nox.Session) -> None:
    """Pytest. AIRD_CI=1 matches the GitHub Actions backend job."""
    if os.environ.get("AIRD_CI") == "1":
        session.install(
            "--require-hashes",
            "--only-binary=:all:",
            "--no-binary=http-ece",
            "-r",
            "requirements-ci.txt",
        )
        # Tests import aird from the checkout (python -m pytest puts it on sys.path).
        session.run(
            "python",
            "-m",
            "pytest",
            "tests/",
            "-q",
            "--tb=short",
            "--cov=aird",
            "--cov-report=xml:coverage.xml",
            *session.posargs,
        )
        return

    _npm_ci(session)
    session.install("-r", "requirements-test.txt")
    session.install("-e", ".[chat]")
    session.run("python", "-m", "pytest", "tests/", *session.posargs)
