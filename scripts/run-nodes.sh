#!/usr/bin/env bash
# Run the four team-run evaluator nodes as local processes (the demo path).
#
# Each node reads nodes/<x>.env (git-ignored, 600) and logs to .run/node-<x>.log.
# The relayer key is taken from the repo .env (only that variable), so the
# nodes never inherit the other secrets there.
#
#   scripts/run-nodes.sh          start a b c d
#   scripts/run-nodes.sh a c      start a subset
#   scripts/run-nodes.sh stop     stop the nodes this script started
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
RUN="$ROOT/.run"
mkdir -p "$RUN" && chmod 700 "$RUN"

if [ "${1:-}" = "stop" ]; then
  for pidfile in "$RUN"/node-*.pid; do
    [ -e "$pidfile" ] || continue
    pid="$(cat "$pidfile")"
    kill "$pid" 2>/dev/null && echo "stopped $(basename "$pidfile" .pid) ($pid)" || true
    rm -f "$pidfile"
  done
  exit 0
fi

NODES=("$@")
[ ${#NODES[@]} -gt 0 ] || NODES=(a b c d)

# The proving worker runs under plain Node and loads the compiled zk package.
pnpm -s -C packages/zk build

OZ_KEY=""
if [ -f .env ]; then
  OZ_KEY="$(grep -E '^OZ_RELAYER_API_KEY=' .env | head -n1 | cut -d= -f2- || true)"
fi

for x in "${NODES[@]}"; do
  envfile="nodes/$x.env"
  if [ ! -f "$envfile" ]; then
    echo "missing $envfile (copy nodes/$x.env.example)" >&2
    exit 1
  fi
  if [ -f "$RUN/node-$x.pid" ] && kill -0 "$(cat "$RUN/node-$x.pid")" 2>/dev/null; then
    echo "node-$x already running (pid $(cat "$RUN/node-$x.pid"))"
    continue
  fi
  (
    set -a
    # shellcheck disable=SC1090
    . "./$envfile"
    [ -z "$OZ_KEY" ] || OZ_RELAYER_API_KEY="$OZ_KEY"
    set +a
    exec pnpm -s -C services/evaluator node:run
  ) >>"$RUN/node-$x.log" 2>&1 &
  echo $! >"$RUN/node-$x.pid"
  echo "started node-$x (pid $!, log .run/node-$x.log)"
done
