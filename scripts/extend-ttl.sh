#!/usr/bin/env bash
# Keep the deployed testnet contracts alive: make the instance and code of
# each one last at least DAYS (default 7) from now. Contract calls do not pay
# for this, so run it before the shortest TTL runs out.
#   scripts/extend-ttl.sh [DAYS] [contract key in deployments/testnet.json ...]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
DAYS="${1:-7}"; shift || true
LEDGERS=$((DAYS * 17280))
[ $# -gt 0 ] || set -- groth16-verifier registry payout-pool case-manager stellar-escrow usdc-escrow
for name in "$@"; do
  id="$(node -p "require('./deployments/testnet.json')['$name'].contract_id")"
  hash="$(node -p "require('./deployments/testnet.json')['$name'].wasm_hash")"
  echo "$name: extending to $DAYS days"
  stellar contract extend --network testnet --source-account "${EVALNET_DEPLOYER:-evalnet-zk}" \
    --id "$id" --durability persistent --ledgers-to-extend "$LEDGERS" --ttl-ledger-only
  stellar contract extend --network testnet --source-account "${EVALNET_DEPLOYER:-evalnet-zk}" \
    --wasm-hash "$hash" --durability persistent --ledgers-to-extend "$LEDGERS" --ttl-ledger-only
done
