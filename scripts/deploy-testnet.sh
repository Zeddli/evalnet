#!/usr/bin/env bash
# Deploy the EvalNet Stellar contracts to testnet and record contract IDs and
# deployment/wiring transaction hashes. Uses the native XLM SAC for stakes,
# fees and bonds: it is
# a built-in deterministic contract, so no issuer, trustline or asset-deploy
# transaction is needed. Identities stay in `stellar keys` storage; no secret
# is read or written by this script.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for tool in stellar node sha256sum; do
  command -v "$tool" >/dev/null || { echo "FATAL: $tool not on PATH" >&2; exit 1; }
done

DEPLOYER="${EVALNET_DEPLOYER:-evalnet-zk}"
NETWORK=testnet
MIN_STAKE="${EVALNET_MIN_STAKE:-10000000}"       # 1 XLM
BOND_AMOUNT="${EVALNET_BOND_AMOUNT:-1000000}"   # 0.1 XLM
EXIT_DELAY="${EVALNET_EXIT_DELAY:-100}"

if ! ADMIN="$(stellar keys public-key "$DEPLOYER" 2>/dev/null)"; then
  echo "Creating and funding testnet identity $DEPLOYER"
  stellar keys generate "$DEPLOYER" --network "$NETWORK" --fund
  ADMIN="$(stellar keys public-key "$DEPLOYER")"
fi
GATEWAY="${EVALNET_GATEWAY_ADDRESS:-$ADMIN}"
TREASURY="${EVALNET_TREASURY_ADDRESS:-$ADMIN}"
# Until a StellarEscrow deployment is selected, only the explicit gateway is
# expected to open cases. Set EVALNET_ESCROW_ADDRESS when wiring that lane.
ESCROW="${EVALNET_ESCROW_ADDRESS:-$ADMIN}"

for package in groth16-verifier evalnet-registry evalnet-case-manager; do
  stellar contract build --locked --package "$package"
done

WASM_DIR=target/wasm32v1-none/release
VERIFIER_WASM="$WASM_DIR/groth16_verifier.wasm"
REGISTRY_WASM="$WASM_DIR/evalnet_registry.wasm"
CASE_MANAGER_WASM="$WASM_DIR/evalnet_case_manager.wasm"
VERIFIER_WASM_HASH="$(sha256sum "$VERIFIER_WASM" | cut -d' ' -f1)"
REGISTRY_WASM_HASH="$(sha256sum "$REGISTRY_WASM" | cut -d' ' -f1)"
CASE_MANAGER_WASM_HASH="$(sha256sum "$CASE_MANAGER_WASM" | cut -d' ' -f1)"
NATIVE_SAC="$(stellar contract id asset --asset native --network "$NETWORK")"

# Constructor VerificationKey values are the exact VKs pinned by fixtures/zk.
# The CLI accepts bare hex BytesN values (without 0x) inside the JSON object.
BALLOT_VK="$(node -e 'const f=require("./fixtures/zk/ballot-fixture.json"); const strip=x=>Array.isArray(x)?x.map(strip):typeof x==="string"?x.replace(/^0x/,""):x&&typeof x==="object"?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,strip(v)])):x; process.stdout.write(JSON.stringify(strip(f.soroban.vk)))')"
CLAIM_VK="$(node -e 'const f=require("./fixtures/zk/claim-fixture.json"); const strip=x=>Array.isArray(x)?x.map(strip):typeof x==="string"?x.replace(/^0x/,""):x&&typeof x==="object"?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,strip(v)])):x; process.stdout.write(JSON.stringify(strip(f.soroban.vk)))')"

LOG_DIR="$(mktemp -d /tmp/evalnet-deploy.XXXXXX)"
trap 'rm -rf "$LOG_DIR"' EXIT
TX_SEQ=0
TX_STDOUT=""
TX_HASH=""

# Run one submitted transaction, preserve its normal stdout in TX_STDOUT and
# extract the submitted hash from the CLI's transaction log line.
run_tx() {
  TX_SEQ=$((TX_SEQ + 1))
  local log="$LOG_DIR/tx-$TX_SEQ.log"
  TX_STDOUT="$("$@" 2> >(tee "$log" >&2))"
  TX_HASH="$(grep -Ei 'transaction|tx[ _-]?hash' "$log" | grep -Eo '[0-9a-f]{64}' | tail -n 1 || true)"
  if [[ ! "$TX_HASH" =~ ^[0-9a-f]{64}$ ]]; then
    echo "FATAL: could not extract transaction hash; full log follows" >&2
    cat "$log" >&2
    return 1
  fi
}

echo "==> Deploy Groth16Verifier (fixture-pinned ballot + claim VKs)"
run_tx stellar contract deploy --network "$NETWORK" --source-account "$DEPLOYER" \
  --wasm "$VERIFIER_WASM" -- \
  --admin "$ADMIN" --ballot_vk "$BALLOT_VK" --claim_vk "$CLAIM_VK"
VERIFIER_ID="$TX_STDOUT"
VERIFIER_TX="$TX_HASH"

echo "==> Deploy EvaluatorRegistry (native XLM SAC: $NATIVE_SAC)"
run_tx stellar contract deploy --network "$NETWORK" --source-account "$DEPLOYER" \
  --wasm "$REGISTRY_WASM" -- \
  --admin "$ADMIN" --stake_token "$NATIVE_SAC" \
  --min_stake "$MIN_STAKE" --exit_delay_ledgers "$EXIT_DELAY"
REGISTRY_ID="$TX_STDOUT"
REGISTRY_TX="$TX_HASH"

echo "==> Deploy CaseManager"
run_tx stellar contract deploy --network "$NETWORK" --source-account "$DEPLOYER" \
  --wasm "$CASE_MANAGER_WASM" -- \
  --admin "$ADMIN" --registry "$REGISTRY_ID" --verifier "$VERIFIER_ID" \
  --fee_token "$NATIVE_SAC" --gateway "$GATEWAY" --escrow "$ESCROW" \
  --treasury "$TREASURY" --bond_amount "$BOND_AMOUNT"
CASE_MANAGER_ID="$TX_STDOUT"
CASE_MANAGER_TX="$TX_HASH"

echo "==> Wire registry.set_case_manager"
run_tx stellar contract invoke --network "$NETWORK" --source-account "$DEPLOYER" \
  --contract-id "$REGISTRY_ID" --send yes -- \
  set_case_manager --case_manager "$CASE_MANAGER_ID"
SET_CASE_MANAGER_TX="$TX_HASH"

export DEPLOYER ADMIN NETWORK NATIVE_SAC MIN_STAKE BOND_AMOUNT EXIT_DELAY
export GATEWAY TREASURY ESCROW
export VERIFIER_ID VERIFIER_TX VERIFIER_WASM VERIFIER_WASM_HASH
export REGISTRY_ID REGISTRY_TX REGISTRY_WASM REGISTRY_WASM_HASH SET_CASE_MANAGER_TX
export CASE_MANAGER_ID CASE_MANAGER_TX CASE_MANAGER_WASM CASE_MANAGER_WASM_HASH

node <<'NODE'
const fs = require('fs');
const path = 'deployments/testnet.json';
const old = JSON.parse(fs.readFileSync(path, 'utf8'));
const superseded = Array.isArray(old.superseded) ? old.superseded : [];
if (old['case-manager'] || old.registry || old['groth16-verifier']) {
  const previous = { ...old };
  delete previous.superseded;
  superseded.push(previous);
}
const out = {
  network: process.env.NETWORK,
  recorded_at: new Date().toISOString(),
  deployer: { alias: process.env.DEPLOYER, address: process.env.ADMIN },
  fee_token: {
    asset: 'native XLM',
    contract_id: process.env.NATIVE_SAC,
    note: 'Native XLM Stellar Asset Contract; deterministic built-in ID, no asset deployment transaction required.',
  },
  'groth16-verifier': {
    contract_id: process.env.VERIFIER_ID,
    wasm: process.env.VERIFIER_WASM,
    wasm_hash: process.env.VERIFIER_WASM_HASH,
    deploy_tx_hash: process.env.VERIFIER_TX,
    ballot_vk: 'fixtures/zk/ballot-fixture.json soroban.vk',
    claim_vk: 'fixtures/zk/claim-fixture.json soroban.vk',
  },
  registry: {
    contract_id: process.env.REGISTRY_ID,
    wasm: process.env.REGISTRY_WASM,
    wasm_hash: process.env.REGISTRY_WASM_HASH,
    deploy_tx_hash: process.env.REGISTRY_TX,
    set_case_manager_tx_hash: process.env.SET_CASE_MANAGER_TX,
    stake_token: process.env.NATIVE_SAC,
    min_stake: Number(process.env.MIN_STAKE),
    exit_delay_ledgers: Number(process.env.EXIT_DELAY),
  },
  'case-manager': {
    contract_id: process.env.CASE_MANAGER_ID,
    wasm: process.env.CASE_MANAGER_WASM,
    wasm_hash: process.env.CASE_MANAGER_WASM_HASH,
    deploy_tx_hash: process.env.CASE_MANAGER_TX,
    registry: process.env.REGISTRY_ID,
    verifier: process.env.VERIFIER_ID,
    fee_token: process.env.NATIVE_SAC,
    gateway: process.env.GATEWAY,
    escrow: process.env.ESCROW,
    treasury: process.env.TREASURY,
    bond_amount: Number(process.env.BOND_AMOUNT),
  },
  superseded,
};
fs.writeFileSync(path, JSON.stringify(out, null, 2) + '\n');
NODE

cat <<EOF

Deployment complete:
  native XLM SAC: $NATIVE_SAC
  groth16-verifier: $VERIFIER_ID (tx $VERIFIER_TX)
  registry: $REGISTRY_ID (deploy tx $REGISTRY_TX, wire tx $SET_CASE_MANAGER_TX)
  case-manager: $CASE_MANAGER_ID (tx $CASE_MANAGER_TX)
Recorded in deployments/testnet.json.
EOF
