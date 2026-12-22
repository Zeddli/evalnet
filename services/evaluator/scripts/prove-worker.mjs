#!/usr/bin/env node
/**
 * Plain-Node proving worker for the evaluator node (T4-H2b).
 *
 * NEVER run this under tsx: snarkjs.groth16.fullProve deadlocks when loaded
 * through tsx's module wrapper. The evaluator spawns it with process.execPath.
 *
 * Protocol:
 *   stdin:  { circuit: "ballot"|"claim"|"withdraw", input: {...} }
 *           (all big integers as decimal strings; idCommits and leaves as arrays)
 *   stdout: { proof: { a: hex, b: hex, c: hex }, publicInputs: [hex, ...] }
 *           in the Soroban byte layout (IF-2) and IF-3 public-input order.
 *
 * Artifacts are the canonical circuits/keys set; SHA256SUMS is verified before
 * any proving. Exit code 0 on success, 1 on error (message on stderr).
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const keysDir = path.join(repoRoot, "circuits", "keys");
const sumsPath = path.join(keysDir, "SHA256SUMS");

const ARTIFACTS = {
  ballot: {
    wasm: path.join(keysDir, "ballot.wasm"),
    zkey: path.join(keysDir, "ballot.zkey"),
    vkey: path.join(keysDir, "ballot_vkey.json"),
  },
  claim: {
    wasm: path.join(keysDir, "claim.wasm"),
    zkey: path.join(keysDir, "claim.zkey"),
    vkey: path.join(keysDir, "claim_vkey.json"),
  },
  withdraw: {
    wasm: path.join(keysDir, "withdraw.wasm"),
    zkey: path.join(keysDir, "withdraw.zkey"),
    vkey: path.join(keysDir, "withdraw_vkey.json"),
  },
};

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function verifyKeys() {
  const sumsText = await readFile(sumsPath, "utf8");
  const expected = new Map();
  for (const line of sumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [hash, filePart] = trimmed.split(/\s+/);
    const fileName = path.basename(filePart);
    expected.set(fileName, hash);
  }
  // Every artifact is pinned, the vkey included (the local self-check uses it).
  for (const files of Object.values(ARTIFACTS)) {
    for (const filePath of Object.values(files)) {
      const fileName = path.basename(filePath);
      const want = expected.get(fileName);
      if (!want) {
        throw new Error(`SHA256SUMS missing entry for ${fileName}`);
      }
      const got = await sha256File(filePath);
      if (got !== want) {
        throw new Error(
          `SHA256 mismatch for ${fileName}: expected ${want}, got ${got}`,
        );
      }
    }
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) throw new Error("no JSON on stdin");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`stdin is not valid JSON: ${e.message}`, { cause: e });
  }
}

async function main() {
  await verifyKeys();

  const request = await readStdin();
  const { circuit, input } = request ?? {};
  if (!Object.hasOwn(ARTIFACTS, circuit ?? "")) {
    throw new Error(`circuit must be ballot, claim or withdraw, got ${JSON.stringify(circuit)}`);
  }

  // Resolve @evalnet/zk from the workspace node_modules. Plain Node understands
  // the workspace symlink because pnpm links it under services/evaluator/node_modules.
  // Plain Node cannot load the package's TypeScript entry, so the worker uses
  // the compiled copy (`pnpm -C packages/zk build`; scripts/run-nodes.sh does it).
  const zk = await import("@evalnet/zk/dist/index.js");

  let witness;
  if (circuit === "ballot") {
    const {
      caseId,
      sk,
      vote,
      salt,
      idCommits,
      memberIndex,
    } = input ?? {};
    witness = await zk.buildBallotWitness({
      caseId: BigInt(caseId),
      sk: BigInt(sk),
      vote: Number(vote),
      salt: BigInt(salt),
      idCommits: idCommits.map((v) => BigInt(v)),
      memberIndex: Number(memberIndex),
    });
  } else if (circuit === "withdraw") {
    const { noteSecret, ballotNullifier, amount, recipient, leaves } = input ?? {};
    witness = await zk.buildWithdrawWitness({
      noteSecret: BigInt(noteSecret),
      ballotNullifier: BigInt(ballotNullifier),
      amount: BigInt(amount),
      recipient: BigInt(recipient),
      leaves: leaves.map((v) => BigInt(v)),
    });
  } else {
    const { caseId, sk, noteSecret, amount } = input ?? {};
    witness = await zk.buildClaimWitness({
      caseId: BigInt(caseId),
      sk: BigInt(sk),
      noteSecret: BigInt(noteSecret),
      amount: BigInt(amount),
    });
  }

  const artifacts = ARTIFACTS[circuit];
  const proveOptions = {
    wasmPath: artifacts.wasm,
    zkeyPath: artifacts.zkey,
  };
  const { groth16Prove, verifyLocally } = zk;
  const { proof, publicSignals } = await groth16Prove(
    witness.circuitInput,
    proveOptions,
  );

  const vk = JSON.parse(await readFile(artifacts.vkey, "utf8"));
  const verified = await verifyLocally(vk, publicSignals, proof);
  if (!verified) {
    throw new Error("local snarkjs verification failed");
  }

  const sorobanProof = zk.toSorobanProof(proof);
  const publicInputs = zk.toSorobanPublicInputs(publicSignals);

  process.stdout.write(
    JSON.stringify({ proof: sorobanProof, publicInputs }),
  );
  // snarkjs worker threads do not terminate on their own; exit cleanly once
  // the proof has been flushed.
  process.exit(0);
}

main().catch((e) => {
  console.error(`prove-worker: ${e.stack ?? e.message}`);
  process.exit(1);
});
