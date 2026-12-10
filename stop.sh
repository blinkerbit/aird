#!/usr/bin/env bash
# Stop aird: the pid start.sh wrote, any `python -m aird`, and whatever listens on the port.
# Usage: ./stop.sh [--port 8001]

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$ROOT/.aird/run"
PID_FILE="$RUN_DIR/aird.pid"

PORT="${AIRD_PORT:-8001}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port|-p) PORT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
}

kill_pid() {
  local pid="$1"
  local label="$2"
  if [[ -z "$pid" || ! "$pid" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if ! kill -0 "$pid" 2>/dev/null; then
    log "already stopped: $label (pid $pid)"
    return 0
  fi
  if kill "$pid" 2>/dev/null; then
    sleep 0.2
    if kill -0 "$pid" 2>/dev/null; then
      kill -9 "$pid" 2>/dev/null || true
      sleep 0.1
    fi
    if kill -0 "$pid" 2>/dev/null; then
      log "FAILED to kill: $label (pid $pid)"
      return 1
    fi
    log "killed: $label (pid $pid)"
    return 0
  fi
  log "FAILED to kill: $label (pid $pid)"
  return 1
}

pids_on_port() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "$port" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp "sport = :$port" 2>/dev/null | sed -n 's/.*pid=\([0-9]\+\).*/\1/p' || true
  fi
}

match_aird_pids() {
  # shellcheck disable=SC2009
  ps -eo pid=,args= 2>/dev/null | while read -r pid args; do
    case "$args" in
      *aird.cli*|*"stop.sh"*|*"start.sh"*) continue ;;
    esac
    if [[ "$args" =~ python([0-9.]*)?\ -m\ aird($|[[:space:]]) ]] \
      || [[ "$args" =~ (^|[[:space:]])aird($|[[:space:]]) ]]; then
      echo "$pid"
    fi
  done
}

log "stopping aird (port $PORT)"

killed=0
failed=0

if [[ -f "$PID_FILE" ]]; then
  if kill_pid "$(tr -d '[:space:]' < "$PID_FILE")" "aird"; then
    killed=$((killed + 1))
  else
    failed=$((failed + 1))
  fi
  rm -f "$PID_FILE"
fi

while read -r pid; do
  [[ -z "$pid" ]] && continue
  if kill_pid "$pid" "aird-match"; then
    killed=$((killed + 1))
  else
    failed=$((failed + 1))
  fi
done < <(match_aird_pids | sort -u)

while read -r pid; do
  [[ -z "$pid" ]] && continue
  name="$(ps -p "$pid" -o comm= 2>/dev/null || echo pid)"
  if kill_pid "$pid" "port:$PORT ($name)"; then
    killed=$((killed + 1))
  else
    failed=$((failed + 1))
  fi
done < <(pids_on_port "$PORT" | sort -u)

if [[ "$killed" -eq 0 && "$failed" -eq 0 ]]; then
  log "no aird processes found"
else
  log "stop done: killed=$killed failed=$failed"
fi

if [[ "$failed" -gt 0 ]]; then
  exit 1
fi
exit 0
