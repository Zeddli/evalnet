#!/usr/bin/env bash
# Run the gateway as a local process on 127.0.0.1:8787 (GATEWAY_URL of the nodes).
#
# Contract ids come from deployments/testnet.json, the signing key from the
# `evalnet-gateway` identity, service credentials from the repo .env (only the
# variables listed below). Logs to .run/gateway.log.
#
#   scripts/run-gateway.sh        start
#   scripts/run-gateway.sh stop   stop
set -euo pipefail
cd "$(dirname "$0")/.."
RUN="$PWD/.run"
PIDFILE="$RUN/gateway.pid"
mkdir -p "$RUN/gateway" && chmod 700 "$RUN" "$RUN/gateway"

if [ "${1:-}" = "stop" ]; then
  [ -f "$PIDFILE" ] && kill "$(cat "$PIDFILE")" 2>/dev/null && echo "gateway stopped" || true
  rm -f "$PIDFILE"
  exit 0
fi
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "gateway already running (pid $(cat "$PIDFILE"))"
  exit 0
fi

for name in STELLAR_RPC_URL STELLAR_NETWORK_PASSPHRASE X402_FACILITATOR_URL \
  OZ_RELAYER_API_KEY PINATA_JWT IPFS_GATEWAY_URL RELAYER_ED25519_SK RELAYER_SECP256K1_SK \
  BASE_SETTLER_SK; do
  value="$({ grep -E "^$name=" .env || true; } | head -n1 | cut -d= -f2- | tr -d '\r' | sed -E "s/^[\"'](.*)[\"']\$/\1/")"
  export "$name=$value"
done
contract() { node -p "require('./deployments/testnet.json')['$1'].contract_id"; }
CASE_MANAGER_ID="$(contract case-manager)"
REGISTRY_ID="$(contract registry)"
GATEWAY_SECRET="$(stellar keys secret evalnet-gateway)"
PAY_TO="$(stellar keys public-key evalnet-gateway)"
DATA_DIR="$RUN/gateway"
# Settling Base jobs needs our contracts there and a key that pays the gas.
if [ -f deployments/base-sepolia.json ] && [ -n "$BASE_SETTLER_SK" ]; then
  BASE_COMMERCE="$(node -p "require('./deployments/base-sepolia.json').commerce.address")"
  BASE_EVALUATOR="$(node -p "require('./deployments/base-sepolia.json').evaluator.address")"
  export BASE_COMMERCE BASE_EVALUATOR
  BASE_USDC_COMMERCE="$(node -p "require('./deployments/base-sepolia.json').usdc_commerce?.address ?? ''")"
  if [ -n "$BASE_USDC_COMMERCE" ]; then
    BASE_SELLER_ACCOUNTS="$(node -p "require('./deployments/base-sepolia.json').seller_accounts.address")"
    export BASE_USDC_COMMERCE BASE_SELLER_ACCOUNTS
  fi
else
  unset BASE_SETTLER_SK
fi
STELLAR_USDC_ESCROW="$(node -p "require('./deployments/testnet.json')['usdc-escrow']?.contract_id ?? ''")"
[ -n "$STELLAR_USDC_ESCROW" ] && export STELLAR_USDC_ESCROW || unset STELLAR_USDC_ESCROW
# The key that pays for settlements on Solana is made here on first use. It needs a little
# devnet SOL, and a USDC account to be paid in: scripts/deploy-solana-escrow.sh sees to both.
if [ -f deployments/solana-devnet.json ]; then
  [ -f "$RUN/solana-settler.key" ] || (umask 077 && openssl rand -hex 32 >"$RUN/solana-settler.key")
  SOLANA_ESCROW="$(node -p "require('./deployments/solana-devnet.json').escrow.program_id")"
  SOLANA_SETTLER_SK="$(cat "$RUN/solana-settler.key")"
  export SOLANA_ESCROW SOLANA_SETTLER_SK
fi
PORT=8787
TRY_SAMPLES=1
export TRY_SAMPLES
export CASE_MANAGER_ID REGISTRY_ID GATEWAY_SECRET PAY_TO DATA_DIR PORT

(cd services/gateway && exec node --import tsx src/index.ts) >>"$RUN/gateway.log" 2>&1 &
echo $! >"$PIDFILE"
echo "started gateway (pid $!, log .run/gateway.log)"
