"""Tests for HTTP worker count calculation."""

import subprocess
import sys
from contextlib import contextmanager
from io import StringIO
from unittest.mock import patch

import pytest

from aird.server_runtime import (
    compute_default_worker_count,
    detect_physical_cpu_count,
    resolve_worker_count,
)


def test_compute_default_worker_count_formula():
    with patch("aird.server_runtime.sys.platform", "darwin"), patch(
        "aird.server_runtime.os.cpu_count", return_value=8
    ), patch(
        "aird.server_runtime.detect_threads_per_core", return_value=2.0
    ), patch("aird.server_runtime.detect_physical_cpu_count", return_value=4):
        assert compute_default_worker_count() == 10  # ceil(1.25 * 2 * 4)


def test_resolve_worker_count_explicit():
    with patch("aird.server_runtime.sys.platform", "linux"):
        assert resolve_worker_count(3) == 3


def test_resolve_worker_count_windows_forces_one():
    with patch("aird.server_runtime.sys.platform", "win32"):
        assert resolve_worker_count(8) == 1


def test_detect_physical_cpu_count_fallback():
    with patch("aird.server_runtime.sys.platform", "darwin"), patch(
        "aird.server_runtime.os.cpu_count", return_value=8
    ), patch("aird.server_runtime.detect_threads_per_core", return_value=2.0):
        assert detect_physical_cpu_count() == 4


@contextmanager
def linux_cpu_budget(affinity, quota, *, cpuinfo_available=True):
    """Model a 12-thread, six-core host without reading the test runner's limits."""
    cpuinfo = "".join(f"core id : {core}\n" for core in range(6))

    def read_file(path, *args, **kwargs):
        if path == "/proc/cpuinfo":
            if not cpuinfo_available:
                raise FileNotFoundError(path)
            return StringIO(cpuinfo)
        if path == "/sys/fs/cgroup/cpu.max":
            if quota is None:
                raise FileNotFoundError(path)
            return StringIO(quota)
        raise AssertionError(f"unexpected file: {path}")

    with (
        patch("aird.server_runtime.sys.platform", "linux"),
        patch("aird.server_runtime.os.cpu_count", return_value=12),
        patch("aird.server_runtime.os.sched_getaffinity", create=True,
              side_effect=OSError if affinity is None else None,
              return_value=set(range(affinity or 0))),
        patch("aird.server_runtime.open", side_effect=read_file, create=True),
        patch.dict("os.environ", {}, clear=True),
    ):
        yield


@pytest.mark.parametrize(("affinity", "quota", "physical", "workers"), [
    (12, "200000 100000", 1, 3),
    (12, "150000 100000", 1, 3),
    (12, "10000 100000", 1, 2),
    (3, "max 100000", 2, 4),
    (3, "500000 100000", 2, 4),
    (8, "200000 100000", 1, 3),
    (12, "2000000 100000", 6, 15),
    (12, "max 100000", 6, 15),
    (12, "100000 0", 6, 15),
    (12, "0 100000", 6, 15),
    (12, "-1 100000", 6, 15),
    (12, "not a quota", 6, 15),
    (12, "", 6, 15),
    (12, None, 6, 15),
    (None, "200000 100000", 1, 3),
    (None, None, 6, 15),
    (0, "max 100000", 6, 15),
])
def test_linux_worker_budget(affinity, quota, physical, workers):
    with linux_cpu_budget(affinity, quota):
        assert detect_physical_cpu_count() == physical
        assert compute_default_worker_count() == workers


def test_cpu_budget_does_not_cap_explicit_worker_overrides():
    with linux_cpu_budget(2, "100000 100000"):
        assert resolve_worker_count() == 2
        with patch.dict("os.environ", {"AIRD_WORKERS": "7"}):
            assert resolve_worker_count() == 7
            assert resolve_worker_count(9) == 9


def test_linux_cpu_budget_without_cpuinfo():
    with linux_cpu_budget(12, "450000 100000", cpuinfo_available=False):
        assert detect_physical_cpu_count() == 3
        assert compute_default_worker_count() == 7  # ceil(1.25 * 5)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux server startup")
def test_startup_worker_count_respects_limits_and_overrides(tmp_path):
    # Run the real CLI parser and startup path in isolation, stopping before
    # binding sockets/forking workers. No user configuration or mail is loaded.
    script = """
from io import StringIO
from unittest.mock import patch
from aird import main

def cpu_file(path, *args, **kwargs):
    if path == "/proc/cpuinfo":
        return StringIO("".join(f"core id : {i}\\n" for i in range(6)))
    assert path == "/sys/fs/cgroup/cpu.max"
    return StringIO("200000 100000")

with (
    patch("aird.server_runtime.os.cpu_count", return_value=12),
    patch("aird.server_runtime.os.sched_getaffinity", return_value=set(range(12))),
    patch("aird.server_runtime.open", side_effect=cpu_file, create=True),
    patch("aird.main.get_data_dir", return_value="."),
    patch("aird.main.print_banner"),
    patch("aird.mail.settings.load_mail_env"),
    patch("aird.event_loop.install_uvloop_if_linux"),
    patch("aird.main._start_server") as start,
):
    main.main()
    start.assert_called_once()
    print(start.call_args.args[-1])
"""
    # Resolve the source checkout independently of subprocess cwd.
    from pathlib import Path
    root = Path(__file__).resolve().parents[1]
    command = [
        sys.executable, "-c", script, "--root", str(tmp_path),
        "--token", "synthetic-access", "--admin-token", "synthetic-admin",
    ]
    env = {"PYTHONPATH": str(root), "HOME": str(tmp_path),
           "AIRD_COOKIE_SECRET": "synthetic-cookie"}
    for args, extra_env, expected in [
        ([], {}, 3),
        ([], {"AIRD_WORKERS": "7"}, 7),
        (["--workers", "9"], {"AIRD_WORKERS": "7"}, 9),
    ]:
        result = subprocess.run(
            [*command, *args], env={**env, **extra_env}, cwd=tmp_path,
            capture_output=True, text=True, check=True,
        )
        assert int(result.stdout.strip().splitlines()[-1]) == expected
