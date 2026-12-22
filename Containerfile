# Aird container image: the server plus the web app, built from this checkout.
#
#   docker build -f Containerfile -t aird .
#   docker run -d --name aird -p 8000:8000 -v aird-data:/data aird
#
# Then open http://localhost:8000/admin/login. The first admin token is in the volume:
#   docker exec aird cat /data/.aird/secrets/admin_token
#
# Everything Aird keeps lives in /data (one volume):
#   /data/<user>/                  each user's files (multi-user mode)
#   /data/.aird/secrets/           admin_token and other generated secrets
#   /data/.aird/data/aird/         database (aird.sqlite3) and aird.log
#   /data/.aird/home/              the server's home folder (host OneDrive tokens)
# A bind mount instead of a volume must be writable by uid 1000:
#   mkdir -p ./aird-data && sudo chown 1000:1000 ./aird-data
#   docker run -d -p 8000:8000 -v "$PWD/aird-data:/data" aird
#
# Flags after the image name are added to the command, e.g. `aird --workers 2`
# or `aird --config /data/aird.json`. Set --workers on small hosts: the default
# (1.25 per CPU thread) counts every CPU of the host and ignores `--cpus`.
# Keep port 8000; the health check uses it. The server speaks plain HTTP: put
# your own TLS proxy (Caddy, nginx, Traefik) in front, with WebSocket upgrades
# passed through.

# Stage 1: build the web app (web/) into aird/static/app/.
FROM node:22-slim AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY scripts/build-web.mjs scripts/gen-web.mjs scripts/web-sections.mjs scripts/
COPY src/themes.css src/
COPY web/package.json web/tsconfig.json web/budgets.json web/
COPY web/src web/src
COPY aird/static/js aird/static/js
COPY aird/next/contracts/wire.schema.json aird/next/contracts/
RUN npm run web:build

# Stage 2: the server code with the built web app, readable by any user (COPY
# keeps the checkout's modes, and a private checkout can be 0700).
FROM python:3.12-slim AS code
COPY aird /app/aird
COPY --from=web /src/aird/static/app /app/aird/static/app
RUN chmod -R u=rwX,go=rX /app/aird && python -m compileall -q /app/aird

# Stage 3: the server.
FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_ROOT_USER_ACTION=ignore \
    HOME=/data/.aird/home \
    XDG_DATA_HOME=/data/.aird/data
WORKDIR /app
COPY requirements.txt .
# requirements.txt plus what setup.py adds on Linux (uvloop), the chat extra
# (bleach), and time zone data for zoneinfo (slim images have none).
RUN pip install -r requirements.txt "uvloop>=0.19.0" "bleach>=6.0" tzdata
COPY --from=code /app/aird aird
RUN useradd --uid 1000 --user-group --no-create-home --home-dir /data/.aird/home --shell /usr/sbin/nologin aird \
    && mkdir -p /data \
    && chown aird:aird /data
USER aird
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=4)"]
ENTRYPOINT ["python", "-m", "aird", "--root", "/data", "--port", "8000", "--multi-user"]
