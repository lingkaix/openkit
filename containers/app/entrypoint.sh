#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -gt 0 ]]; then
  exec "$@"
fi

if [[ -n "${PORT:-}" && -n "${OPENKIT_HTTP_PORT:-}" && "${PORT}" != "${OPENKIT_HTTP_PORT}" ]]; then
  echo "PORT and OPENKIT_HTTP_PORT must match when both are set." >&2
  exit 1
fi

export CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-8080}"
export OPENKIT_HTTP_PORT="${OPENKIT_HTTP_PORT:-${PORT:-4317}}"
export PORT="${OPENKIT_HTTP_PORT}"
export OPENKIT_CORE_MODE="${OPENKIT_CORE_MODE:-server}"
export OPENKIT_BIND_HOST="${OPENKIT_BIND_HOST:-127.0.0.1}"
export OPENKIT_DATA_ROOT="${OPENKIT_DATA_ROOT:-/data/openkit}"
# Local identity is reachable only inside the container's loopback boundary.
if [[ "${OPENKIT_CORE_MODE}" == "local" ]]; then
  export CADDY_BIND_HOST=127.0.0.1
else
  export CADDY_BIND_HOST=0.0.0.0
fi

nanocore_pid=""
caddy_pid=""

stop_nanocore() {
  if [[ -n "${nanocore_pid}" ]] && kill -0 "${nanocore_pid}" >/dev/null 2>&1; then
    kill "${nanocore_pid}" >/dev/null 2>&1 || true
    wait "${nanocore_pid}" || true
  fi
}

stop_processes() {
  if [[ -n "${caddy_pid}" ]] && kill -0 "${caddy_pid}" >/dev/null 2>&1; then
    kill "${caddy_pid}" >/dev/null 2>&1 || true
    wait "${caddy_pid}" || true
  fi
  stop_nanocore
}

trap stop_processes EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

mkdir -p "${OPENKIT_DATA_ROOT}"

node /app/nanocore/dist/index.js &
nanocore_pid="$!"

unanswered=0
starting_attempts=0
while :; do
  probe_status=0
  node -e 'fetch(process.argv[1], {signal: AbortSignal.timeout(1000)}).then(async r => { const body = await r.json().catch(() => null); if (r.ok && body?.status === "ok") process.exit(0); if (r.status === 503 && body?.status === "starting") process.exit(2); process.exit(1); }).catch(() => process.exit(1))' "http://127.0.0.1:${OPENKIT_HTTP_PORT}/api/health" || probe_status="$?"

  if [[ "${probe_status}" -eq 0 ]]; then
    break
  fi

  if ! kill -0 "${nanocore_pid}" >/dev/null 2>&1; then
    wait "${nanocore_pid}"
    exit 1
  fi

  if [[ "${probe_status}" -eq 2 ]]; then
    unanswered=0
    starting_attempts=$((starting_attempts + 1))
    if [[ "${starting_attempts}" -eq 1 || $((starting_attempts % 15)) -eq 0 ]]; then
      echo "NanoCore is still starting its modules on 127.0.0.1:${OPENKIT_HTTP_PORT} (${starting_attempts}s)." >&2
    fi
  else
    unanswered=$((unanswered + 1))
    if [[ "${unanswered}" -ge 120 ]]; then
      echo "NanoCore did not become ready on 127.0.0.1:${OPENKIT_HTTP_PORT} within 120 seconds." >&2
      exit 1
    fi
  fi

  sleep 1
done

caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
caddy_pid="$!"
# Either service exiting must stop tini so the container restart policy can recover both.
wait -n "${nanocore_pid}" "${caddy_pid}" || exit "$?"
exit 1
