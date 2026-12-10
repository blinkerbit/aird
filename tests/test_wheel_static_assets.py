"""Ensure release wheels ship all package data and template-referenced static assets.

Marked slow: the default fixture runs ``npm run js:share`` and ``python -m build``.
Local/default pytest excludes ``slow`` (see pytest.ini). CI re-enables them and can
pass ``AIRD_TEST_WHEEL`` to reuse the wheel already built in the workflow.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path

import pytest

pytestmark = pytest.mark.slow

ROOT = Path(__file__).resolve().parents[1]
PKG = ROOT / "aird"

PACKAGE_DATA_SUFFIXES = {
    ".html",
    ".css",
    ".js",
    ".png",
    ".ico",
    ".svg",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
}

#: Folders whose data files the wheel must carry, and the kinds of file that count.
PACKAGE_DATA = (
    (PKG / "templates", PACKAGE_DATA_SUFFIXES),
    (PKG / "static", PACKAGE_DATA_SUFFIXES),
    # Wire contracts and the data the new server packages read, such as calendar holidays.
    (PKG / "next", {".json"}),
)

STATIC_REF_RE = re.compile(r"""/static/([A-Za-z0-9_./-]+)""")


def _source_package_data_paths() -> set[str]:
    paths: set[str] = set()
    for base, suffixes in PACKAGE_DATA:
        if not base.is_dir():
            continue
        for path in base.rglob("*"):
            if not path.is_file():
                continue
            if path.suffix.lower() not in suffixes:
                continue
            paths.add(path.relative_to(ROOT).as_posix())
    return paths


def _source_python_modules() -> set[str]:
    modules: set[str] = set()
    for path in PKG.rglob("*.py"):
        if "__pycache__" in path.parts:
            continue
        rel = path.relative_to(ROOT).as_posix()
        if rel.startswith("aird/ms/"):
            continue
        modules.add(rel)
    return modules


def _template_referenced_static_paths() -> set[str]:
    refs: set[str] = set()
    templates = PKG / "templates"
    for path in templates.rglob("*.html"):
        text = path.read_text(encoding="utf-8")
        for match in STATIC_REF_RE.findall(text):
            clean = match.split("?", 1)[0].strip("/")
            if clean:
                refs.add(f"aird/static/{clean}")
    return refs


def _wheel_members(wheel: Path) -> set[str]:
    with zipfile.ZipFile(wheel) as zf:
        return {name for name in zf.namelist() if not name.endswith("/")}


@contextmanager
def _build_lock(path: Path):
    deadline = time.time() + 300
    while True:
        try:
            path.mkdir()
            break
        except FileExistsError:
            if path.is_file():
                path.unlink(missing_ok=True)
                continue
            if time.time() > deadline:
                raise TimeoutError(path)
            try:
                if time.time() - path.stat().st_mtime > 180:
                    path.rmdir()
                    continue
            except FileNotFoundError:
                continue
            time.sleep(0.5)
    try:
        yield
    finally:
        try:
            path.rmdir()
        except OSError:
            pass


def _reuse_prebuilt_wheel() -> Path | None:
    """Reuse only when AIRD_TEST_WHEEL is set (CI); never auto-pick stale dist/."""
    raw = (os.environ.get("AIRD_TEST_WHEEL") or "").strip()
    if not raw:
        return None
    path = Path(raw)
    if path.is_file():
        return path
    pytest.fail(f"AIRD_TEST_WHEEL is set but not a file: {path}")


@pytest.fixture(scope="module")
def built_wheel(tmp_path_factory: pytest.TempPathFactory) -> Path:
    reused = _reuse_prebuilt_wheel()
    if reused is not None:
        return reused

    pytest.importorskip("build")
    lock = Path(tempfile.gettempdir()) / "aird-pytest-wheel.lockdir"
    with _build_lock(lock):
        if (ROOT / "package.json").is_file():
            npm = shutil.which("npm")
            if npm:
                subprocess.run(
                    [npm, "run", "js:share"],
                    cwd=ROOT,
                    check=True,
                    capture_output=True,
                    text=True,
                )
        out = tmp_path_factory.mktemp("dist")
        subprocess.run(
            [sys.executable, "-m", "build", "--wheel", "-o", str(out)],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        wheels = sorted(out.glob("aird-*.whl"))
        assert wheels, "build produced no wheel"
        return wheels[-1]


@pytest.mark.parametrize("rel", sorted(_source_package_data_paths()))
def test_package_data_exists_in_source_tree(rel: str) -> None:
    assert (ROOT / rel).is_file(), f"missing source asset: {rel}"


def test_built_wheel_includes_all_package_data(built_wheel: Path) -> None:
    members = _wheel_members(built_wheel)
    missing = sorted(_source_package_data_paths() - members)
    assert not missing, f"wheel missing package data ({len(missing)}):\n" + "\n".join(missing)


def test_built_wheel_includes_all_python_modules(built_wheel: Path) -> None:
    members = _wheel_members(built_wheel)
    missing = sorted(_source_python_modules() - members)
    assert not missing, f"wheel missing python modules ({len(missing)}):\n" + "\n".join(missing)


def test_built_wheel_includes_template_referenced_static_assets(built_wheel: Path) -> None:
    members = _wheel_members(built_wheel)
    refs = _template_referenced_static_paths()
    missing = sorted(refs - members)
    assert not missing, (
        f"wheel missing static assets referenced by templates ({len(missing)}):\n"
        + "\n".join(missing)
    )
