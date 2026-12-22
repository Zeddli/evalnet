#!/usr/bin/env bash
# Replace only the CaseManager on testnet: the registry (with its registered
# nodes) and the verifier stay. Make sure no case is open first: the old
# contract loses its registry rights, so it can no longer release members.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEPLOYER="${EVALNET_DEPLOYER:-evalnet-zk}"
NETWORK=testnet
FILE=deployments/testnet.json
get() { node -p "const d=require('./$FILE'); $1"; }

stellar contract build --locked --package evalnet-case-manager
WASM=target/wasm32v1-none/release/evalnet_case_manager.wasm
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

run_tx() { # stdout in OUT, transaction hash in HASH
  OUT="$("$@" 2> >(tee "$LOG" >&2))"
  sleep 1
  HASH="$(grep -Ei 'transaction|tx[ _-]?hash' "$LOG" | grep -Eo '[0-9a-f]{64}' | tail -n 1 || true)"
  [[ "$HASH" =~ ^[0-9a-f]{64}$ ]] || { echo "FATAL: no transaction hash" >&2; exit 1; }
}

run_tx stellar contract deploy --network "$NETWORK" --source-account "$DEPLOYER" \
  --wasm "$WASM" -- \
  --admin "$(stellar keys public-key "$DEPLOYER")" \
  --registry "$(get 'd.registry.contract_id')" \
  --verifier "$(get 'd["groth16-verifier"].contract_id')" \
  --fee_token "$(get 'd["case-manager"].fee_token')" \
  --gateway "$(get 'd["case-manager"].gateway')" \
  --escrow "${EVALNET_ESCROW_ADDRESS:-$(get 'd["case-manager"].escrow')}" \
  --treasury "$(get 'd["case-manager"].treasury')" \
  --bond_amount "$(get 'd["case-manager"].bond_amount')"
export NEW_ID="$OUT" DEPLOY_TX="$HASH"
export WASM_HASH="$(sha256sum "$WASM" | cut -d' ' -f1)"

run_tx stellar contract invoke --network "$NETWORK" --source-account "$DEPLOYER" \
  --contract-id "$(get 'd.registry.contract_id')" --send yes -- \
  set_case_manager --case_manager "$NEW_ID"
export WIRE_TX="$HASH"

node <<'NODE'
const fs = require('fs');
const path = 'deployments/testnet.json';
const d = JSON.parse(fs.readFileSync(path, 'utf8'));
d.superseded = [...(d.superseded ?? []), { 'case-manager': d['case-manager'] }];
d['case-manager'] = {
  ...d['case-manager'],
  contract_id: process.env.NEW_ID,
  wasm_hash: process.env.WASM_HASH,
  deploy_tx_hash: process.env.DEPLOY_TX,
  escrow: process.env.EVALNET_ESCROW_ADDRESS ?? d['case-manager'].escrow,
};
d.registry.set_case_manager_tx_hash = process.env.WIRE_TX;
fs.writeFileSync(path, JSON.stringify(d, null, 2) + '\n');
NODE
echo "case-manager: $NEW_ID (deploy $DEPLOY_TX, wire $WIRE_TX)"
echo "Set CASE_MANAGER_ID in nodes/*.env and restart the gateway and nodes."
