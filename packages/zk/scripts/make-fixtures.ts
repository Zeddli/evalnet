/**
 * Generates the committed ZK fixtures used by both the TS tests and the
 * Rust groth16-verifier tests:
 *
 *   fixtures/zk/poseidon-vectors.json  — circomlibjs Poseidon vectors for
 *                                        1, 2 and 3 inputs
 *   fixtures/zk/ballot-fixture.json    — a real ballot proof + vk, both in
 *                                        snarkjs decimal form and in the
 *                                        Soroban byte layout
 *   fixtures/zk/claim-fixture.json     — same, for the claim circuit
 *
 * Requires artifacts from `circuits/test.sh` (wasm, zkey, vkey json for BOTH
 * circuits) unless --no-proof is passed (then only poseidon vectors are
 * written).
 *
 * Run via: pnpm --filter @evalnet/zk make-fixtures [--no-proof]
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  FIELD_MODULUS,
  buildBallotWitness,
  buildClaimWitness,
  buildMerkleTree,
  poseidon,
  toFieldBytes,
  toSorobanProof,
  toSorobanPublicInputs,
  toSorobanVk,
} from "../src/index.js";
import type { Groth16ProofJson, VerificationKeyJson } from "snarkjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const circuitsBuild = path.join(repoRoot, "circuits", "build");
// Committed fixtures pin the vk deployed on testnet; only overwrite them on purpose.
const fixturesOut = process.env.ZK_FIXTURES_OUT
  ? path.resolve(process.env.ZK_FIXTURES_OUT)
  : path.join(repoRoot, "fixtures", "zk");

const NO_PROOF = process.argv.includes("--no-proof");

const execFileP = promisify(execFile);

/** Runs a command, inheriting stdio into this process's logs on failure. */
async function run(cmd: string, args: string[]): Promise<void> {
  try {
    await execFileP(cmd, args, { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${(err as Error).message}`, { cause: err });
  }
}

interface PoseidonVector {
  /** number of inputs (1, 2, 3) */
  t: number;
  /** decimal strings */
  inputs: string[];
  /** decimal string */
  output: string;
  /** big-endian 32-byte hex, same as BytesN<32> on-chain */
  output_hex256: string;
  inputs_hex256: string[];
}

async function poseidonVectors(): Promise<{ vectors: PoseidonVector[] }> {
  const vectors: PoseidonVector[] = [];
  const rMinus1 = FIELD_MODULUS - 1n;
  const samples: bigint[] = [
    0n,
    1n,
    2n,
    123n,
    0xdeadbeefn,
    2n ** 64n - 1n,
    FIELD_MODULUS / 2n,
    rMinus1,
  ];
  const combos: bigint[][] = [
    [samples[1]!],
    [samples[3]!],
    [samples[6]!],
    [rMinus1],
    [samples[1]!, samples[3]!],
    [samples[4]!, samples[7]!],
    [rMinus1, 0n],
    [samples[6]!, samples[2]!],
    [samples[1]!, samples[3]!, samples[4]!],
    [rMinus1, rMinus1, rMinus1],
    [0n, 0n, 0n],
    [samples[5]!, samples[7]!, samples[3]!],
  ];
  for (const inputs of combos) {
    const out = await poseidon(inputs);
    vectors.push({
      t: inputs.length,
      inputs: inputs.map((v) => v.toString()),
      output: out.toString(),
      output_hex256: toFieldBytes(out),
      inputs_hex256: inputs.map((v) => toFieldBytes(v)),
    });
  }
  return { vectors };
}

/**
 * Proves `circuitInput` through the pinned snarkjs CLI (0.8.1) and verifies
 * with the exported vkey. We do NOT call the snarkjs JS API here: under tsx
 * its worker threads deadlock (works fine under plain node and vitest — see
 * packages/zk tests for API coverage).
 */
async function cliProve(
  circuit: string,
  wasmPath: string,
  zkeyPath: string,
  vkeyPath: string,
  circuitInput: Record<string, string | string[]>,
): Promise<{ proof: Groth16ProofJson; publicSignals: string[] }> {
  const tmpInput = path.join(circuitsBuild, `${circuit}_input.json`);
  const tmpProof = path.join(circuitsBuild, `${circuit}_proof.json`);
  const tmpPublic = path.join(circuitsBuild, `${circuit}_public.json`);
  const tmpWtns = `${zkeyPath}.tmp.wtns`;
  writeFileSync(tmpInput, JSON.stringify(circuitInput));
  await run("snarkjs", ["wtns", "calculate", wasmPath, tmpInput, tmpWtns]);
  await run("snarkjs", ["groth16", "prove", zkeyPath, tmpWtns, tmpProof, tmpPublic]);
  await run("snarkjs", ["groth16", "verify", vkeyPath, tmpPublic, tmpProof]);
  rmSync(tmpWtns, { force: true });

  return {
    proof: JSON.parse(readFileSync(tmpProof, "utf8")) as Groth16ProofJson,
    publicSignals: JSON.parse(readFileSync(tmpPublic, "utf8")) as string[],
  };
}

/** Shared fixture shape for ballot and claim. */
function buildFixtureObject(args: {
  circuit: string;
  if3Order: string[];
  witnessPublicInputs: bigint[];
  proof: Groth16ProofJson;
  vkJsonParsed: VerificationKeyJson;
  reference: Record<string, unknown>;
}): {
  circuit: string;
  curve: string;
  if3_public_inputs: unknown;
  soroban: unknown;
  snarkjs: unknown;
  reference: Record<string, unknown>;
  meta: { constraints: number | null; generated_at: string };
} {
  return {
    circuit: args.circuit,
    curve: "bn254",
    if3_public_inputs: {
      order: args.if3Order,
      /** canonical BytesN<32> big-endian hex */
      hex: toSorobanPublicInputs(args.witnessPublicInputs.map((v) => v.toString())),
    },
    soroban: {
      proof: toSorobanProof(args.proof as Groth16ProofJson),
      vk: toSorobanVk(args.vkJsonParsed),
    },
    snarkjs: {
      publicSignals: args.witnessPublicInputs.map((v) => v.toString()),
      proof: args.proof,
      verification_key: args.vkJsonParsed,
    },
    reference: args.reference,
    meta: {
      constraints: readConstraintCount(args.circuit),
      generated_at: new Date().toISOString(),
    },
  };
}

async function ballotFixture() {
  const wasmPath = path.join(circuitsBuild, "ballot", "ballot_js", "ballot.wasm");
  const zkeyPath = path.join(circuitsBuild, "ballot.zkey");
  const vkeyPath = path.join(circuitsBuild, "ballot_vkey.json");
  for (const p of [wasmPath, zkeyPath, vkeyPath]) {
    if (!readExists(p)) {
      throw new Error(`missing build artifact ${p} — run circuits/test.sh first`);
    }
  }

  // Fixed demo ballot: medium tier (n=7), member 3 votes approve on case 42.
  const memberSks = [11n, 22n, 33n, 44n, 55n, 66n, 77n];
  const idCommits = await Promise.all(memberSks.map((sk) => poseidon([sk])));
  const tree = await buildMerkleTree(idCommits);

  const sk = memberSks[3]!;
  const witness = await buildBallotWitness({
    caseId: 42n,
    sk,
    vote: 1,
    salt: 0x1234_5678_9abc_def0_1122_3344_5566_7788n,
    idCommits,
    memberIndex: 3,
  });

  const { proof } = await cliProve(
    "ballot",
    wasmPath,
    zkeyPath,
    vkeyPath,
    witness.circuitInput,
  );
  const vkJsonParsed = JSON.parse(readFileSync(vkeyPath, "utf8")) as VerificationKeyJson;

  return buildFixtureObject({
    circuit: "ballot",
    if3Order: ["case_id", "committee_root", "nullifier", "vote_commit"],
    witnessPublicInputs: witness.publicInputs,
    proof,
    vkJsonParsed,
    reference: {
      /** demo committee leaves (id_commit = Poseidon(sk)) */
      member_id_commits_hex256: idCommits.map((v) => toFieldBytes(v)),
      committee_root_hex256: toFieldBytes(tree.root),
      nullifier_hex256: toFieldBytes(witness.nullifier),
      vote_commit_hex256: toFieldBytes(witness.voteCommit),
      id_commit_hex256: toFieldBytes(witness.idCommit),
    },
  });
}

/**
 * Fixed demo claim: the same case (42) and sk as the ballot fixture (member
 * 3, one of the winners), claiming a per-winner payout of 1000000 base units.
 */
async function claimFixture() {
  const wasmPath = path.join(circuitsBuild, "claim", "claim_js", "claim.wasm");
  const zkeyPath = path.join(circuitsBuild, "claim.zkey");
  const vkeyPath = path.join(circuitsBuild, "claim_vkey.json");
  for (const p of [wasmPath, zkeyPath, vkeyPath]) {
    if (!readExists(p)) {
      throw new Error(`missing build artifact ${p} — run circuits/test.sh first`);
    }
  }

  const sk = 44n; // memberSks[3] — the ballot fixture's voter (a winner)
  const witness = await buildClaimWitness({
    caseId: 42n,
    sk,
    noteSecret: 0x6e6f74655f736563726574n, // "note_secret"
    amount: 1_000_000n,
  });

  const { proof } = await cliProve(
    "claim",
    wasmPath,
    zkeyPath,
    vkeyPath,
    witness.circuitInput,
  );
  const vkJsonParsed = JSON.parse(readFileSync(vkeyPath, "utf8")) as VerificationKeyJson;

  return buildFixtureObject({
    circuit: "claim",
    if3Order: ["case_id", "nullifier", "note_commit", "amount"],
    witnessPublicInputs: witness.publicInputs,
    proof,
    vkJsonParsed,
    reference: {
      nullifier_hex256: toFieldBytes(witness.nullifier),
      note_commit_hex256: toFieldBytes(witness.noteCommit),
    },
  });
}

function readExists(p: string): boolean {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
}

function readConstraintCount(circuit: string): number | null {
  try {
    const info = readFileSync(path.join(circuitsBuild, `constraint_count_${circuit}.txt`), "utf8");
    const m = info.match(/# of Constraints: (\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

async function main() {
  mkdirSync(fixturesOut, { recursive: true });

  writeFileSync(
    path.join(fixturesOut, "poseidon-vectors.json"),
    JSON.stringify(await poseidonVectors(), null, 2) + "\n",
  );
  console.log(`wrote ${path.join(fixturesOut, "poseidon-vectors.json")}`);

  if (!NO_PROOF) {
    const ballot = await ballotFixture();
    writeFileSync(
      path.join(fixturesOut, "ballot-fixture.json"),
      JSON.stringify(ballot, null, 2) + "\n",
    );
    console.log(
      `wrote ${path.join(fixturesOut, "ballot-fixture.json")} ` +
        `(constraints: ${ballot.meta.constraints as number}, local verify: ok)`,
    );

    const claim = await claimFixture();
    writeFileSync(
      path.join(fixturesOut, "claim-fixture.json"),
      JSON.stringify(claim, null, 2) + "\n",
    );
    console.log(
      `wrote ${path.join(fixturesOut, "claim-fixture.json")} ` +
        `(constraints: ${claim.meta.constraints as number}, local verify: ok)`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
