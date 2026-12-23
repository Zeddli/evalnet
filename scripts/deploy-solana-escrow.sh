#!/usr/bin/env bash
# Build our Solana escrow and deploy it to devnet, then record it in
# deployments/solana-devnet.json. Needs the Solana CLI 4.5 and about 1 devnet SOL.
#
#   PAYER=<keypair.json> scripts/deploy-solana-escrow.sh
#
# The program's own keypair is .run/solana-escrow-program.json: its address is
# the `declare_id!` in the source. PAYER stays the upgrade authority.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${PAYER:?a Solana keypair file with devnet SOL}"
URL="${SOLANA_RPC_URL:-https://api.devnet.solana.com}"
USDC=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
PROGRAM_KEY=.run/solana-escrow-program.json
SO=adapters/solana/target/deploy/evalnet_solana_escrow.so
FILE=deployments/solana-devnet.json

# Devnet refuses new programs in older bytecode versions.
(cd adapters/solana && cargo build-sbf --arch v3 --tools-version v1.57)
ID="$(solana-keygen pubkey "$PROGRAM_KEY")"
grep -q "declare_id!(\"$ID\")" adapters/solana/programs/escrow/src/lib.rs || { echo "declare_id! is not $ID" >&2; exit 1; }
OUT="$(solana program deploy --url "$URL" --keypair "$PAYER" --program-id "$PROGRAM_KEY" --output json "$SO")"
TX="$(node -p 'JSON.parse(process.argv[1]).signature' "$OUT")"
node -e '
  const fs = require("fs");
  const [file, program_id, program_sha256, deploy_tx, usdc] = process.argv.slice(1);
  const d = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { network: "solana-devnet", live_jobs: [] };
  d.escrow = { program_id, program_sha256, deploy_tx };
  d.usdc = usdc;
  fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");' \
  "$FILE" "$ID" "$(sha256sum "$SO" | cut -d' ' -f1)" "$TX" "$USDC"
echo "escrow program: $ID ($TX)"

# The gateway's account there: SOL for fees, and a USDC account for the x402 payments.
[ -f .run/solana-settler.key ] || (umask 077 && openssl rand -hex 32 >.run/solana-settler.key)
SETTLER="$(cd services/gateway && node --import tsx -e '
  const { readFileSync } = await import("node:fs");
  const { solanaSender } = await import("./src/solana-escrow.ts");
  const seed = Buffer.from(readFileSync("../../.run/solana-settler.key", "utf8").trim(), "hex");
  console.log((await solanaSender("http://127.0.0.1:1", new Uint8Array(seed))).signer.address);' --input-type=module)"
solana transfer --url "$URL" --keypair "$PAYER" --allow-unfunded-recipient "$SETTLER" 0.2 >/dev/null
spl-token create-account "$USDC" --url "$URL" --owner "$SETTLER" --fee-payer "$PAYER" >/dev/null 2>&1 || true
echo "gateway account: $SETTLER"
