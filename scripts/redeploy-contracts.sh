#!/usr/bin/env bash
# Replace contracts on testnet and wire them, keeping the registry and its
# registered nodes. Make sure no case is open first: the old CaseManager loses
# its registry rights, so it can no longer release members.
#   scripts/redeploy-contracts.sh            PayoutPool + CaseManager + StellarEscrow
#   scripts/redeploy-contracts.sh verifier   also the Groth16Verifier
# A pool accepts deposits from one CaseManager for life, so they move together.
# Payouts still in an old pool stay withdrawable there. An escrow and its
# CaseManager name each other, so they move together too; finish the jobs of
# the old escrow first.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

DEPLOYER="${EVALNET_DEPLOYER:-evalnet-zk}"
FILE=deployments/testnet.json
WASM_DIR=target/wasm32v1-none/release
get() { node -p "const d=require('./$FILE'); $1"; }
# Records each step at once, so a failure later never loses a contract id.
record() { # <contract key> <json fields>
  node -e '
    const fs = require("fs");
    const [file, key, fields] = process.argv.slice(1);
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    const next = JSON.parse(fields);
    if (next.contract_id && d[key]) (d.superseded ??= []).push({ [key]: { ...d[key] } });
    if (next.contract_id) delete d[key]?.set_depositor_tx_hash;
    d[key] = { ...d[key], ...next };
    fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");' "$FILE" "$1" "$2"
}

LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
run_tx() { # stdout in OUT, transaction hash in HASH
  OUT="$("$@" 2> >(tee "$LOG" >&2))"
  sleep 1
  HASH="$(grep -Ei 'transaction|tx[ _-]?hash' "$LOG" | grep -Eo '[0-9a-f]{64}' | tail -n 1 || true)"
  [[ "$HASH" =~ ^[0-9a-f]{64}$ ]] || { echo "FATAL: no transaction hash" >&2; exit 1; }
}
deploy() { # <contract key> <wasm name> <constructor args…>, SALT optional
  local key="$1" wasm="$WASM_DIR/$2.wasm"; shift 2
  run_tx stellar contract deploy --network testnet --source-account "$DEPLOYER" --wasm "$wasm" ${SALT:+--salt "$SALT"} -- "$@"
  record "$key" "$(printf '{"contract_id":"%s","wasm":"%s","wasm_hash":"%s","deploy_tx_hash":"%s"}' \
    "$OUT" "$wasm" "$(sha256sum "$wasm" | cut -d' ' -f1)" "$HASH")"
  echo "$key: $OUT ($HASH)"
}
invoke() { # <contract id> <function and args…>
  local id="$1"; shift
  run_tx stellar contract invoke --network testnet --source-account "$DEPLOYER" --contract-id "$id" --send yes -- "$@"
}
vk() { # the CLI wants bare hex inside the JSON object
  node -p "JSON.stringify(require('./fixtures/zk/$1-fixture.json').soroban.vk).replaceAll('\"0x', '\"')"
}

for package in groth16-verifier evalnet-payout-pool evalnet-case-manager evalnet-stellar-escrow; do
  stellar contract build --locked --package "$package"
done
ADMIN="$(stellar keys public-key "$DEPLOYER")"
TOKEN="$(get 'd["case-manager"].fee_token')"

if [ "${1:-}" = "verifier" ]; then
  deploy groth16-verifier groth16_verifier --admin "$ADMIN" \
    --ballot_vk "$(vk ballot)" --claim_vk "$(vk claim)" --withdraw_vk "$(vk withdraw)"
  record groth16-verifier '{"withdraw_vk":"fixtures/zk/withdraw-fixture.json soroban.vk"}'
fi
VERIFIER="$(get 'd["groth16-verifier"].contract_id')"

# A recorded pool without a depositor is left over from a failed run: use it.
if [ "$(get 'Boolean(d["payout-pool"] && !d["payout-pool"].set_depositor_tx_hash)')" = "true" ]; then
  POOL="$(get 'd["payout-pool"].contract_id')"
else
  deploy payout-pool evalnet_payout_pool --admin "$ADMIN" --verifier "$VERIFIER" --token "$TOKEN"
  POOL="$OUT"
fi
# The CaseManager must know the escrow's address before the escrow exists.
ESCROW_SALT="$(openssl rand -hex 32)"
ESCROW="$(stellar contract id wasm --network testnet --source-account "$DEPLOYER" --salt "$ESCROW_SALT")"
deploy case-manager evalnet_case_manager --admin "$ADMIN" \
  --registry "$(get 'd.registry.contract_id')" --verifier "$VERIFIER" --fee_token "$TOKEN" \
  --gateway "$(get 'd["case-manager"].gateway')" \
  --escrow "$ESCROW" \
  --treasury "$(get 'd["case-manager"].treasury')" --payout_pool "$POOL" \
  --bond_amount "$(get 'd["case-manager"].bond_amount')"
CASE_MANAGER="$OUT"
record case-manager "$(printf '{"verifier":"%s","payout_pool":"%s","escrow":"%s"}' "$VERIFIER" "$POOL" "$ESCROW")"

invoke "$POOL" set_depositor --depositor "$CASE_MANAGER"
record payout-pool "$(printf '{"verifier":"%s","token":"%s","set_depositor_tx_hash":"%s"}' "$VERIFIER" "$TOKEN" "$HASH")"
invoke "$(get 'd.registry.contract_id')" set_case_manager --case_manager "$CASE_MANAGER"
record registry "$(printf '{"set_case_manager_tx_hash":"%s"}' "$HASH")"

SALT="$ESCROW_SALT" deploy stellar-escrow evalnet_stellar_escrow --admin "$ADMIN" \
  --case_manager "$CASE_MANAGER" --token "$TOKEN" --fee_token "$TOKEN"
[ "$OUT" = "$ESCROW" ] || { echo "FATAL: the escrow is not at the address the CaseManager trusts" >&2; exit 1; }
record stellar-escrow "$(printf '{"case_manager":"%s","token":"%s"}' "$CASE_MANAGER" "$TOKEN")"

echo "Done. Restart the gateway and nodes: they read the ids from $FILE."
