#!/usr/bin/env bash
# Run the four team-run evaluator nodes as local processes (the demo path).
#
# Each node reads nodes/<x>.env (git-ignored, 600) and logs to .run/node-<x>.log.
# Only the relayer key (and, for OpenRouter nodes, the OpenRouter key) is taken
# from the repo .env, so the nodes never inherit the other secrets there.
#
#   scripts/run-nodes.sh          start e f g h (the four registered demo nodes)
#   scripts/run-nodes.sh c e      start a subset
#   FAULTY_NODE=<x> scripts/run-nodes.sh
#                                 fault drill: node x casts the opposite of what it judged
#   scripts/run-nodes.sh stop [x] stop the nodes this script started, or only those named
#   scripts/run-nodes.sh withdraw e --to <address> [...]
#                                 withdraw node e's private payouts (safe while it runs)
#
# Contract ids come from deployments/testnet.json, not from nodes/<x>.env.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
RUN="$ROOT/.run"
mkdir -p "$RUN" && chmod 700 "$RUN"

if [ "${1:-}" = "stop" ]; then
  shift
  PIDFILES=("$RUN"/node-*.pid)
  if [ $# -gt 0 ]; then
    PIDFILES=()
    for x in "$@"; do PIDFILES+=("$RUN/node-$x.pid"); done
  fi
  for pidfile in "${PIDFILES[@]}"; do
    [ -e "$pidfile" ] || continue
    pid="$(cat "$pidfile")"
    kill "$pid" 2>/dev/null && echo "stopped $(basename "$pidfile" .pid) ($pid)" || true
    rm -f "$pidfile"
  done
  exit 0
fi

ACTION=run
if [ "${1:-}" = "withdraw" ]; then
  ACTION=withdraw
  shift
  [ $# -gt 0 ] || { echo "usage: run-nodes.sh withdraw <node> --to <address> [...]" >&2; exit 2; }
  WITHDRAW_ARGS=("${@:2}")
  set -- "$1"
fi

NODES=("$@")
[ ${#NODES[@]} -gt 0 ] || NODES=(e f g h)

# The proving worker runs under plain Node and loads the compiled zk package.
pnpm -s -C packages/zk build

# Print one variable from the repo .env (empty when absent), quotes stripped.
env_value() {
  [ -f .env ] || return 0
  { grep -E "^$1=" .env || true; } | head -n1 | cut -d= -f2- | sed -E "s/^[\"'](.*)[\"']\$/\1/"
}
OZ_KEY="$(env_value OZ_RELAYER_API_KEY)"
OPENROUTER_KEY="$(env_value OPENROUTER_API_KEY)"

contract() { node -p "require('./deployments/testnet.json')['$1'].contract_id"; }
CASE_MANAGER="$(contract case-manager)"
REGISTRY="$(contract registry)"
POOL="$(contract payout-pool)"

# Environment of node $1, for a subshell that then runs the node.
load_node_env() {
  set -a
  # shellcheck disable=SC1090
  . "./nodes/$1.env"
  CASE_MANAGER_ID="$CASE_MANAGER" REGISTRY_ID="$REGISTRY" PAYOUT_POOL_ID="$POOL"
  [ -z "$OZ_KEY" ] || OZ_RELAYER_API_KEY="$OZ_KEY"
  # Only OpenRouter nodes get that key; one set in nodes/<x>.env wins.
  if [ "${EVALNET_MODEL_BACKEND:-}" = "openrouter" ]; then
    OPENROUTER_API_KEY="${OPENROUTER_API_KEY:-$OPENROUTER_KEY}"
  fi
  [ "${FAULTY_NODE:-}" != "$1" ] || EVALNET_FAULTY_JUDGE=1
  set +a
}

for x in "${NODES[@]}"; do
  envfile="nodes/$x.env"
  if [ ! -f "$envfile" ]; then
    echo "missing $envfile (copy nodes/$x.env.example)" >&2
    exit 1
  fi
  if [ "$ACTION" = "withdraw" ]; then
    load_node_env "$x"
    cd services/evaluator && exec node --import tsx src/node/withdraw.ts "${WITHDRAW_ARGS[@]}"
  fi
  if [ -f "$RUN/node-$x.pid" ] && kill -0 "$(cat "$RUN/node-$x.pid")" 2>/dev/null; then
    echo "node-$x already running (pid $(cat "$RUN/node-$x.pid"))"
    continue
  fi
  (
    load_node_env "$x"
    # One process, no pnpm/tsx wrappers, so `stop` reaches the node itself.
    cd services/evaluator && exec node --import tsx src/node/run.ts
  ) >>"$RUN/node-$x.log" 2>&1 &
  echo $! >"$RUN/node-$x.pid"
  echo "started node-$x (pid $!, log .run/node-$x.log)"
done
