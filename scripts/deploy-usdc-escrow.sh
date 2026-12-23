#!/usr/bin/env bash
# Deploy UsdcEscrow to Stellar testnet and record it in deployments/testnet.json.
# It only reads our CaseManager, so nothing else has to change.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
DEPLOYER="${EVALNET_DEPLOYER:-evalnet-zk}"
FILE=deployments/testnet.json
WASM=target/wasm32v1-none/release/evalnet_usdc_escrow.wasm
USDC=CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA           # Circle's, on testnet
MESSENGER=CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP     # Circle's TokenMessengerMinterV2
CASE_MANAGER="$(node -p "require('./$FILE')['case-manager'].contract_id")"

stellar contract build --locked --package evalnet-usdc-escrow
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
ID="$(stellar contract deploy --network testnet --source-account "$DEPLOYER" --wasm "$WASM" -- \
  --case_manager "$CASE_MANAGER" --usdc "$USDC" --token_messenger "$MESSENGER" 2> >(tee "$LOG" >&2))"
sleep 1
HASH="$(grep -Ei 'transaction|tx[ _-]?hash' "$LOG" | grep -Eo '[0-9a-f]{64}' | tail -n 1)"
node -e '
  const fs = require("fs");
  const [file, contract_id, wasm, wasm_hash, deploy_tx_hash, case_manager, usdc, token_messenger] = process.argv.slice(1);
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  if (d["usdc-escrow"]) (d.superseded ??= []).push({ "usdc-escrow": d["usdc-escrow"] });
  d["usdc-escrow"] = { contract_id, wasm, wasm_hash, deploy_tx_hash, case_manager, usdc, token_messenger };
  fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");' \
  "$FILE" "$ID" "$WASM" "$(sha256sum "$WASM" | cut -d' ' -f1)" "$HASH" "$CASE_MANAGER" "$USDC" "$MESSENGER"
echo "usdc-escrow: $ID ($HASH)"
