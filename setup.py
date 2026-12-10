import subprocess
import sys
from pathlib import Path

from setuptools import find_packages, setup
from setuptools.command.build_py import build_py as _BuildPy
from setuptools.command.sdist import sdist as _Sdist

ROOT = Path(__file__).resolve().parent


def _build_frontend_bundles() -> None:
    """Generate the git-ignored JS bundles before packaging (fail closed).

    Templates reference ``aird-core.js`` and ``share/app.js``; both are build
    artifacts produced from ``aird/static/js`` sources, so every sdist/wheel
    build regenerates them instead of relying on committed copies.
    """
    subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "build_frontend.py")],
        cwd=ROOT,
        check=True,
    )


class BuildPyWithFrontend(_BuildPy):
    def run(self) -> None:
        _build_frontend_bundles()
        super().run()


class SdistWithFrontend(_Sdist):
    def run(self) -> None:
        _build_frontend_bundles()
        super().run()


install_requires = [
    "tornado>=6.5.9",
    "uvloop>=0.19.0; sys_platform == 'linux'",
    "ldap3>=2.9.1",
    "aiofiles>=25.1.0",
    "argon2-cffi>=23.1.0",
    "requests>=2.34.2",
    "urllib3>=2.8.0",
    "cryptography>=50.0.2",
    "chardet>=7.6.0,<8.0.0",
    "pyasn1>=0.6.4",
    "webauthn>=3.0.1",
    "watchdog>=4.0.0",
    "pywebpush>=2.5.0",
]

extras_require = {
    "compress": ["zstandard>=0.22.0"],
    "native": ["maturin>=1.4,<2"],
    "chat": ["bleach>=6.0"],
    "all": ["zstandard>=0.22.0", "maturin>=1.4,<2", "bleach>=6.0"],
}

setup(
    name="aird",
    version="0.5.8",
    packages=find_packages(exclude=["aird.ms", "aird.ms.*"]),
    cmdclass={"build_py": BuildPyWithFrontend, "sdist": SdistWithFrontend},
    include_package_data=True,
    package_data={"aird": [
        "templates/*.html",
        "static/css/*.css",
        "static/css/**/*.css",
        "static/js/*.js",
        "static/js/**/*.js",
        "static/app/*",
        "static/app/**/*",
        "static/img/*",
        "static/img/**/*",
        "static/favicon.*",
        "static/*.html",  # pwa-shell.html, the offline page
        "static/manifest.webmanifest",
        "static/vendor/swagger/*",
        "next/**/*.json",  # wire contracts, and data such as calendar holidays
    ]},
    entry_points={
        "console_scripts": [
            "aird=aird.main:main",
            "aird-cli=aird.cli.main:main",
            "aird-gitlab-mcp=aird.plugins.gitlab.mcp:main",
        ],
    },
    install_requires=install_requires,
    extras_require=extras_require,
    author="Viswantha Srinivas P",
    author_email="psviswanatha@gmail.com",
    description="Self-hosted file browser, editor, and LAN file transfer",
    url="https://github.com/blinkerbit/aird",
    project_urls={
        "Documentation": "https://github.com/blinkerbit/aird/tree/main/docs",
        "Issues": "https://github.com/blinkerbit/aird/issues",
        "PyPI": "https://pypi.org/project/aird/",
    },
    long_description=open("README.md", encoding="utf-8").read(),
    long_description_content_type="text/markdown",
    license="Custom",
    classifiers=[
        "Development Status :: 4 - Beta",
        "Environment :: Web Environment",
        "Framework :: AsyncIO",
        "Intended Audience :: Developers",
        "Intended Audience :: System Administrators",
        "License :: Other/Proprietary License",
        "Operating System :: OS Independent",
        "Programming Language :: Python :: 3",
        "Programming Language :: Python :: 3.10",
        "Programming Language :: Python :: 3.11",
        "Programming Language :: Python :: 3.12",
        "Programming Language :: Python :: 3.13",
        "Programming Language :: Python :: 3.14",
        "Topic :: Communications :: File Sharing",
        "Topic :: Internet :: WWW/HTTP",
    ],
    python_requires=">=3.10",
)
