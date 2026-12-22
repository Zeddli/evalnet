/**
 * Writes fixtures/zk/withdraw-fixture.json: a real withdraw proof made with the
 * canonical circuits/keys, for the contract tests and the deploy script.
 *   pnpm -C packages/zk build && node packages/zk/scripts/make-withdraw-fixture.mjs
 * Plain node only: snarkjs hangs under tsx.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  buildWithdrawWitness,
  groth16Prove,
  poseidon,
  toFieldBytes,
  toSorobanProof,
  toSorobanVk,
  verifyLocally,
} from "../dist/index.js";

const root = new URL("../../../", import.meta.url);
const file = (p) => fileURLToPath(new URL(p, root));

// The claim fixture's note (case 42, sk 44), as leaf 1 of a 3-note pool.
const amount = 1_000_000n;
const noteSecret = 0x6e6f74655f736563726574n;
const ballotNullifier = await poseidon([44n, 42n]);
const witness = await buildWithdrawWitness({
  noteSecret,
  ballotNullifier,
  amount,
  recipient: 0x00112233445566778899aabbccddeeff00112233445566778899aabbccddeeffn,
  leaves: [
    await poseidon([1n, amount, 101n]),
    await poseidon([noteSecret, amount, ballotNullifier]),
    await poseidon([2n, amount, 102n]),
  ],
});
const { proof, publicSignals } = await groth16Prove(witness.circuitInput, {
  wasmPath: file("circuits/keys/withdraw.wasm"),
  zkeyPath: file("circuits/keys/withdraw.zkey"),
});
const vk = JSON.parse(readFileSync(file("circuits/keys/withdraw_vkey.json"), "utf8"));
if (!(await verifyLocally(vk, publicSignals, proof))) throw new Error("proof does not verify");

writeFileSync(
  file("fixtures/zk/withdraw-fixture.json"),
  JSON.stringify(
    {
      circuit: "withdraw",
      curve: "bn254",
      if3_public_inputs: {
        order: ["root", "note_nullifier", "recipient", "amount"],
        hex: witness.publicInputs.map((v) => toFieldBytes(v)),
      },
      soroban: { proof: toSorobanProof(proof), vk: toSorobanVk(vk) },
    },
    null,
    2,
  ) + "\n",
);
process.exit(0); // snarkjs worker threads keep the process alive
