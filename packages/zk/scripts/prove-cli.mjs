#!/usr/bin/env node
/**
 * prove-cli.mjs — CLI proving wrapper for the e2e Rust tests (T2-H2b).
 *
 * PLAIN NODE (never tsx): the snarkjs JS API deadlocks under tsx (see
 * packages/zk/src/prove.ts). This script therefore uses the snarkjs CLI
 * (same pattern as scripts/make-fixtures.ts, which works under tsx
 * because it never touches the JS API) and builds witness inputs with
 * circomlibjs directly. The IF-3 formulas below mirror
 * src/witness.ts / src/claim.ts / src/merkle.ts; any divergence fails
 * loudly — the Rust e2e checks the public inputs against the on-chain
 * committee root and nullifiers before the proof is ever submitted.
 *
 * Protocol: reads one JSON object from STDIN
 *   { "circuit": "ballot" | "claim", "input": { ... } }
 * where input mirrors the packages/zk typed-input shapes with big values
 * as decimal strings (coerced here):
 *   ballot: { caseId, sk, vote (0|1), salt, idCommits: ["dec", ...], memberIndex }
 *   claim:  { caseId, sk, noteSecret, amount }
 * and writes one JSON object to STDOUT:
 *   { "proof": { "a": hex, "b": hex, "c": hex },   // Soroban byte layout (IF-2)
 *     "publicInputs": ["0x..64hex", ...] }         // canonical BE, IF-3 order
 *
 * Artifacts come from circuits/build (circuits/test.sh); missing build
 * artifacts fail with a clear message.
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildPoseidon } from "circomlibjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const buildDir = path.join(repoRoot, "circuits", "build");

const ARTIFACTS = {
  ballot: {
    wasm: path.join(buildDir, "ballot", "ballot_js", "ballot.wasm"),
    zkey: path.join(buildDir, "ballot.zkey"),
    vkey: path.join(buildDir, "ballot_vkey.json"),
  },
  claim: {
    wasm: path.join(buildDir, "claim", "claim_js", "claim.wasm"),
    zkey: path.join(buildDir, "claim.zkey"),
    vkey: path.join(buildDir, "claim_vkey.json"),
  },
};

const FIELD_MODULUS =
  0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

/** Coerce a JSON scalar (decimal string or integer) to bigint exactly. */
function toBig(v, what) {
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  throw new Error(`${what} must be a decimal string or integer, got ${JSON.stringify(v)}`);
}

function assertCanonical(v, what = "field element") {
  if (v < 0n || v >= FIELD_MODULUS) {
    throw new Error(`${what} is not canonical: ${v} (must be 0 <= v < r)`);
  }
}

/** 32-byte big-endian hex ("0x" + 64 chars) for a canonical field element. */
function toFieldHex(v) {
  assertCanonical(v);
  return "0x" + v.toString(16).padStart(64, "0");
}

function beHexCoord(v, what) {
  const n = typeof v === "string" ? BigInt(v) : v;
  if (n < 0n || n >= 1n << 256n) throw new Error(`${what} exceeds 32 bytes`);
  return n.toString(16).padStart(64, "0");
}

/**
 * snarkjs G2 = [[x.c0, x.c1], [y.c0, y.c1]] -> x.c1||x.c0||y.c1||y.c0
 * (EIP-197 order; the c0/c1 swap is the critical part — mirrors
 * src/serialize.ts g2Bytes).
 */
function sorobanProof(proof) {
  const [ax, ay] = proof.pi_a;
  const [[bxC0, bxC1], [byC0, byC1]] = proof.pi_b;
  const [cx, cy] = proof.pi_c;
  return {
    a: "0x" + beHexCoord(ax, "a.x") + beHexCoord(ay, "a.y"),
    b:
      "0x" +
      beHexCoord(bxC1, "b.x.c1") + beHexCoord(bxC0, "b.x.c0") +
      beHexCoord(byC1, "b.y.c1") + beHexCoord(byC0, "b.y.c0"),
    c: "0x" + beHexCoord(cx, "c.x") + beHexCoord(cy, "c.y"),
  };
}

// ---------------------------------------------------------------------------
// IF-3 witness assembly (mirrors src/witness.ts, src/claim.ts, src/merkle.ts)
// ---------------------------------------------------------------------------

const MERKLE_DEPTH = 4;
const MERKLE_LEAVES = 1 << MERKLE_DEPTH; // 16

let poseidonInstance = null;
async function poseidon(inputs) {
  if (inputs.length < 1 || inputs.length > 5) {
    throw new Error(`poseidon: 1..5 inputs supported, got ${inputs.length}`);
  }
  poseidonInstance ??= await buildPoseidon();
  return poseidonInstance.F.toObject(poseidonInstance(inputs));
}

/** Depth-4 binary Merkle over id_commits, zero-padded to 16 leaves. */
async function merkleTree(leaves) {
  if (leaves.length > MERKLE_LEAVES) {
    throw new Error(`merkle: max ${MERKLE_LEAVES} leaves, got ${leaves.length}`);
  }
  const levels = [[...leaves]];
  while (levels[levels.length - 1].length < MERKLE_LEAVES) {
    levels[0].push(0n);
  }
  for (let d = 0; d < MERKLE_DEPTH; d++) {
    const prev = levels[d];
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(await poseidon([prev[i], prev[i + 1]]));
    }
    levels.push(next);
  }
  return { root: levels[MERKLE_DEPTH][0], levels };
}

function merklePath(tree, index) {
  const pathElements = [];
  const pathIndex = [];
  let i = index;
  for (let d = 0; d < MERKLE_DEPTH; d++) {
    const level = tree.levels[d];
    const sibling = i % 2 === 0 ? i + 1 : i - 1;
    pathElements.push(level[sibling]);
    pathIndex.push(i % 2);
    i >>= 1;
  }
  return { pathElements, pathIndex };
}

async function ballotInput(raw) {
  if (!Array.isArray(raw.idCommits)) throw new Error("ballot input needs idCommits: string[]");
  const caseId = toBig(raw.caseId, "caseId");
  const sk = toBig(raw.sk, "sk");
  const salt = toBig(raw.salt, "salt");
  const vote = toBig(raw.vote, "vote");
  if (vote !== 0n && vote !== 1n) throw new Error("vote must be 0 or 1");
  const memberIndex = Number(raw.memberIndex);
  const idCommits = raw.idCommits.map((v, i) => toBig(v, `idCommits[${i}]`));
  for (const leaf of idCommits) assertCanonical(leaf, "id_commit");
  assertCanonical(sk, "sk");
  assertCanonical(salt, "salt");
  if (!(memberIndex >= 0 && memberIndex < idCommits.length)) {
    throw new Error(`memberIndex ${memberIndex} out of range`);
  }

  const idCommit = await poseidon([sk]);
  if (BigInt(idCommit) !== BigInt(idCommits[memberIndex])) {
    throw new Error(`sk does not match idCommits[${memberIndex}]: not this member's leaf`);
  }
  const tree = await merkleTree(idCommits);
  const { pathElements, pathIndex } = merklePath(tree, memberIndex);

  const nullifier = await poseidon([sk, caseId]);
  const voteCommit = await poseidon([vote, salt, nullifier]);

  const publicInputs = [caseId, tree.root, nullifier, voteCommit];
  publicInputs.forEach((v, i) => assertCanonical(v, `public_inputs[${i}]`));

  return {
    publicInputs,
    circuitInput: {
      case_id: caseId.toString(),
      committee_root: tree.root.toString(),
      nullifier: nullifier.toString(),
      vote_commit: voteCommit.toString(),
      sk: sk.toString(),
      path_elements: pathElements.map((v) => v.toString()),
      path_index: pathIndex.map((v) => v.toString()),
      vote: vote.toString(),
      salt: salt.toString(),
    },
  };
}

async function claimInput(raw) {
  const caseId = toBig(raw.caseId, "caseId");
  const sk = toBig(raw.sk, "sk");
  const noteSecret = toBig(raw.noteSecret, "noteSecret");
  const amount = toBig(raw.amount, "amount");
  assertCanonical(sk, "sk");
  assertCanonical(noteSecret, "note_secret");
  if (caseId < 0n || caseId >= 2n ** 64n) throw new Error("caseId must fit u64");
  if (amount < 0n || amount >= 2n ** 128n) {
    throw new Error(`amount must be 0 <= amount < 2^128, got ${amount}`);
  }

  const nullifier = await poseidon([sk, caseId]);
  const noteCommit = await poseidon([noteSecret, amount, nullifier]);

  const publicInputs = [caseId, nullifier, noteCommit, amount];
  publicInputs.forEach((v, i) => assertCanonical(v, `public_inputs[${i}]`));

  return {
    publicInputs,
    circuitInput: {
      case_id: caseId.toString(),
      nullifier: nullifier.toString(),
      note_commit: noteCommit.toString(),
      amount: amount.toString(),
      sk: sk.toString(),
      note_secret: noteSecret.toString(),
    },
  };
}

// ---------------------------------------------------------------------------
// snarkjs CLI: witness -> proof -> local verify
// ---------------------------------------------------------------------------

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
  } catch (err) {
    const stderr = err.stderr ? err.stderr.toString() : "";
    throw new Error(`${cmd} ${args.join(" ")} failed: ${stderr || err.message}`, { cause: err });
  }
}

function proveViaCli(circuit, circuitInput) {
  const a = ARTIFACTS[circuit];
  const missing = Object.values(a).filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(
      `missing circuit artifacts: ${missing.join(", ")} — run circuits/test.sh first`,
    );
  }
  const tmp = mkdtempSync(path.join(tmpdir(), "evalnet-prove-"));
  try {
    const inputJson = path.join(tmp, "input.json");
    const wtns = path.join(tmp, "witness.wtns");
    const proofJson = path.join(tmp, "proof.json");
    const publicJson = path.join(tmp, "public.json");
    writeFileSync(inputJson, JSON.stringify(circuitInput));
    // Use the circuit's own generate_witness script (same directory as the
    // wasm) — computes the witness with the local wasm calculator.
    const gen = path.join(buildDir, circuit, `${circuit}_js`, "generate_witness.js");
    run("node", [gen, a.wasm, inputJson, wtns]);
    run("snarkjs", ["groth16", "prove", a.zkey, wtns, proofJson, publicJson]);
    // Local sanity check before any chain use (same as the node API flow).
    run("snarkjs", ["groth16", "verify", a.vkey, publicJson, proofJson]);
    const proof = JSON.parse(readFileSync(proofJson, "utf8"));
    const publicSignals = JSON.parse(readFileSync(publicJson, "utf8"));
    return { proof, publicSignals };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
let request;
try {
  request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
} catch (err) {
  console.error(`prove-cli: invalid JSON on stdin: ${err.message}`);
  process.exit(1);
}

const { circuit, input } = request ?? {};
if (circuit !== "ballot" && circuit !== "claim") {
  console.error(`prove-cli: circuit must be "ballot" or "claim", got ${JSON.stringify(circuit)}`);
  process.exit(1);
}

try {
  const witness =
    circuit === "ballot" ? await ballotInput(input ?? {}) : await claimInput(input ?? {});
  const { proof, publicSignals } = proveViaCli(circuit, witness.circuitInput);
  // The circuit's public signals must equal the witness-derived values.
  const fromSnarkjs = publicSignals.map((s) => BigInt(s));
  if (
    fromSnarkjs.length !== witness.publicInputs.length ||
    fromSnarkjs.some((v, i) => v !== witness.publicInputs[i])
  ) {
    throw new Error("snarkjs public signals mismatch the witness inputs");
  }
  process.stdout.write(
    JSON.stringify({
      proof: sorobanProof(proof),
      publicInputs: witness.publicInputs.map((v) => toFieldHex(v)),
    }),
  );
} catch (err) {
  console.error(`prove-cli: ${err.message}`);
  process.exit(1);
}
