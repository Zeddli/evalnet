import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildBallotWitness,
  buildClaimWitness,
  poseidon,
  groth16Prove,
  proveBallot,
  proveClaim,
  toFieldBytes,
  toSorobanPublicInputs,
  verifyLocally,
} from "../src/index.js";
import type { VerificationKeyJson } from "snarkjs";

// The committed canonical key set (circuits/keys), the one the deployed
// verifier pins, so these tests always run. vitest runs with the package dir as cwd.
const repoRoot = path.resolve(process.cwd(), "..", "..");
const keysDir = path.join(repoRoot, "circuits", "keys");
const ballotWasm = path.join(keysDir, "ballot.wasm");
const ballotZkey = path.join(keysDir, "ballot.zkey");
const ballotVkey = path.join(keysDir, "ballot_vkey.json");
const claimWasm = path.join(keysDir, "claim.wasm");
const claimZkey = path.join(keysDir, "claim.zkey");
const claimVkey = path.join(keysDir, "claim_vkey.json");
const ballotReady =
  existsSync(ballotWasm) && existsSync(ballotZkey) && existsSync(ballotVkey);
const claimReady = existsSync(claimWasm) && existsSync(claimZkey) && existsSync(claimVkey);

function readVk(p: string): VerificationKeyJson {
  return JSON.parse(readFileSync(p, "utf8")) as VerificationKeyJson;
}

describe.skipIf(!ballotReady)("proveBallot (needs circuits/test.sh artifacts)", () => {
  it("proves the demo ballot from typed inputs and verifies locally", async () => {
    const memberSks = [11n, 22n, 33n, 44n, 55n, 66n, 77n];
    const idCommits = await Promise.all(memberSks.map((sk) => poseidon([sk])));

    const result = await proveBallot(
      {
        caseId: 42n,
        sk: memberSks[3]!,
        vote: 1,
        salt: 0x1234_5678_9abc_def0_1122_3344_5566_7788n,
        idCommits,
        memberIndex: 3,
      },
      { wasmPath: ballotWasm, zkeyPath: ballotZkey },
    );

    // NODE API shape: Soroban byte layout + canonical BytesN<32> hex (IF-3 order)
    expect(result.proof.a).toMatch(/^0x[0-9a-f]{128}$/);
    expect(result.proof.b).toMatch(/^0x[0-9a-f]{256}$/);
    expect(result.proof.c).toMatch(/^0x[0-9a-f]{128}$/);
    expect(result.publicInputs).toEqual([
      "0x000000000000000000000000000000000000000000000000000000000000002a",
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
    ]);

    // Cross-check: low-level snarkjs prove + snarkjs verify agree.
    const witness = await buildBallotWitness({
      caseId: 42n,
      sk: memberSks[3]!,
      vote: 1,
      salt: 0x1234_5678_9abc_def0_1122_3344_5566_7788n,
      idCommits,
      memberIndex: 3,
    });
    const { proof, publicSignals } = await groth16Prove(witness.circuitInput, {
      wasmPath: ballotWasm,
      zkeyPath: ballotZkey,
    });
    expect(toSorobanPublicInputs(publicSignals)).toEqual(result.publicInputs);
    await expect(verifyLocally(readVk(ballotVkey), publicSignals, proof)).resolves.toBe(true);
  }, 120_000);
});

describe.skipIf(!claimReady)("proveClaim (needs circuits/test.sh artifacts)", () => {
  const claimInput = {
    caseId: 42n,
    sk: 44n,
    noteSecret: 0x6e6f74655f736563726574n,
    amount: 1_000_000n,
  };

  it("proves the demo claim and verifies locally with snarkjs", async () => {
    const result = await proveClaim(claimInput, {
      wasmPath: claimWasm,
      zkeyPath: claimZkey,
    });

    // NODE API shape: IF-3 order [case_id, nullifier, note_commit, amount]
    const nullifier = await poseidon([claimInput.sk, claimInput.caseId]);
    expect(result.publicInputs).toEqual([
      "0x000000000000000000000000000000000000000000000000000000000000002a",
      toFieldBytes(nullifier),
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
      // amount = 1000000 = 0xf4240
      "0x00000000000000000000000000000000000000000000000000000000000f4240",
    ]);

    // prove+verify with snarkjs itself (decimal JSON path)
    const witness = await buildClaimWitness(claimInput);
    const { proof, publicSignals } = await groth16Prove(witness.circuitInput, {
      wasmPath: claimWasm,
      zkeyPath: claimZkey,
    });
    expect(publicSignals.length).toBe(4);
    await expect(verifyLocally(readVk(claimVkey), publicSignals, proof)).resolves.toBe(true);
    expect(toSorobanPublicInputs(publicSignals)).toEqual(result.publicInputs);
  }, 120_000);

  it("wrong sk -> witness fails (circuit constraint unsatisfied)", async () => {
    const witness = await buildClaimWitness(claimInput);
    // Public nullifier/note_commit are computed from the real sk; feeding a
    // wrong private sk must violate nullifier = Poseidon(sk, case_id).
    const wrongSk = { ...witness.circuitInput, sk: "45" };
    await expect(
      groth16Prove(wrongSk, { wasmPath: claimWasm, zkeyPath: claimZkey }),
    ).rejects.toThrow();
  }, 120_000);
});
