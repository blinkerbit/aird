#!/usr/bin/env bash
# Stop any running aird, then start it again.
# Usage: ./start.sh [--port 8001] [--foreground]

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT/.aird/run"
LOG_FILE="$RUN_DIR/aird.log"
PID_FILE="$RUN_DIR/aird.pid"

PORT="${AIRD_PORT:-8001}"
FOREGROUND=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port|-p) PORT="$2"; shift 2 ;;
    --foreground|-f) FOREGROUND=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

resolve_python() {
  if [[ -x "$ROOT/.venv/bin/python" ]]; then
    echo "$ROOT/.venv/bin/python"
    return
  fi
  if command -v python3 >/dev/null 2>&1; then
    command -v python3
    return
  fi
  if command -v python >/dev/null 2>&1; then
    command -v python
    return
  fi
  echo "python not found (expected .venv/bin/python or python3 on PATH)" >&2
  exit 1
}

mkdir -p "$RUN_DIR"

log "restart: stopping any running aird..."
bash "$ROOT/stop.sh" --port "$PORT"
sleep 0.4

PYTHON="$(resolve_python)"
log "using python: $PYTHON"
log "starting aird on port $PORT..."

cd "$ROOT"

if [[ "$FOREGROUND" -eq 1 ]]; then
  log "foreground mode (Ctrl+C to stop)"
  exec "$PYTHON" -m aird --port "$PORT"
fi

if [[ -f "$LOG_FILE" ]]; then
  mv -f "$LOG_FILE" "$LOG_FILE.prev" 2>/dev/null || true
fi

nohup "$PYTHON" -m aird --port "$PORT" >"$LOG_FILE" 2>&1 &
aird_pid=$!
echo "$aird_pid" >"$PID_FILE"
log "aird pid $aird_pid written to $PID_FILE"
log "aird log: $LOG_FILE"

url="http://127.0.0.1:${PORT}/health"
ok=0
for _ in $(seq 1 30); do
  sleep 0.5
  if ! kill -0 "$aird_pid" 2>/dev/null; then
    log "FAILED: aird exited early. See $LOG_FILE"
    exit 1
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      ok=1
      break
    fi
  fi
done

if [[ "$ok" -eq 1 ]]; then
  log "OK: aird started (pid $aird_pid) - $url"
  exit 0
fi

if kill -0 "$aird_pid" 2>/dev/null; then
  if ! command -v curl >/dev/null 2>&1; then
    log "OK: aird process running (pid $aird_pid); curl missing so health not probed"
    exit 0
  fi
  log "WARN: aird process is running (pid $aird_pid) but $url not ready yet - check $LOG_FILE"
  exit 0
fi

log "FAILED: aird did not start"
exit 1
