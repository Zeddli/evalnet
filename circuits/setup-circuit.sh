#!/usr/bin/env bash
# Phase-2 setup for ONE circuit, reusing build/pot14_final.ptau, and copy its
# keys into keys/. The other circuits' keys are not touched, so contracts that
# pin them stay valid. Usage: circuits/setup-circuit.sh withdraw
set -euo pipefail
cd "$(dirname "$0")"
c="${1:?circuit name}"
[ -f "$c/$c.circom" ] || { echo "no circuit $c" >&2; exit 1; }
[ -f build/pot14_final.ptau ] || { echo "run test.sh first (needs the ptau)" >&2; exit 1; }
if [ -f "keys/$c.zkey" ] && [ "${FORCE:-0}" != 1 ]; then
  echo "keys/$c.zkey exists; FORCE=1 replaces it (then redeploy its verifier)" >&2; exit 1
fi
mkdir -p "build/$c"
circom "$c/$c.circom" --wasm --r1cs -o "build/$c" -l node_modules
snarkjs groth16 setup "build/$c/$c.r1cs" build/pot14_final.ptau "build/${c}_0000.zkey"
snarkjs zkey contribute "build/${c}_0000.zkey" "build/$c.zkey" \
  --name="evalnet phase-2 contribution" -e="$(head -c 48 /dev/urandom | base64 | tr -d '\n')"
snarkjs zkey verify "build/$c/$c.r1cs" build/pot14_final.ptau "build/$c.zkey"
snarkjs zkey export verificationkey "build/$c.zkey" "build/${c}_vkey.json"
cp "build/$c.zkey" "keys/$c.zkey"
cp "build/$c/${c}_js/$c.wasm" "keys/$c.wasm"
cp "build/${c}_vkey.json" "keys/${c}_vkey.json"
(cd keys && sha256sum ./*.zkey ./*.wasm ./*_vkey.json > SHA256SUMS)
