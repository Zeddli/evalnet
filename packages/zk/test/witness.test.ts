import { describe, expect, it } from "vitest";

import { buildBallotWitness } from "../src/witness.js";
import { buildClaimWitness, MAX_AMOUNT } from "../src/claim.js";
import { FIELD_MODULUS } from "../src/poseidon.js";
import { poseidon } from "../src/poseidon.js";
import { buildMerkleTree, merklePath } from "../src/merkle.js";

async function demo() {
  const memberSks = [11n, 22n, 33n, 44n, 55n, 66n, 77n];
  const idCommits = await Promise.all(memberSks.map((sk) => poseidon([sk])));
  return { memberSks, idCommits };
}

describe("buildBallotWitness (IF-3)", () => {
  it("computes id_commit, nullifier and vote_commit per IF-3", async () => {
    const { memberSks, idCommits } = await demo();
    const sk = memberSks[3]!;
    const salt = 0x1234n;
    const w = await buildBallotWitness({
      caseId: 42n,
      sk,
      vote: 1,
      salt,
      idCommits,
      memberIndex: 3,
    });
    expect(w.idCommit).toBe(await poseidon([sk]));
    expect(w.nullifier).toBe(await poseidon([sk, 42n]));
    expect(w.voteCommit).toBe(await poseidon([1n, salt, w.nullifier]));
  });

  it("public inputs are in IF-3 order [case_id, committee_root, nullifier, vote_commit]", async () => {
    const { memberSks, idCommits } = await demo();
    const w = await buildBallotWitness({
      caseId: 42n,
      sk: memberSks[3]!,
      vote: 0,
      salt: 1n,
      idCommits,
      memberIndex: 3,
    });
    expect(w.publicInputs).toEqual([42n, w.committeeRoot, w.nullifier, w.voteCommit]);
    expect(w.circuitInput["case_id"]).toBe("42");
    expect(w.circuitInput["committee_root"]).toBe(w.committeeRoot.toString());
    expect(w.circuitInput["nullifier"]).toBe(w.nullifier.toString());
    expect(w.circuitInput["vote_commit"]).toBe(w.voteCommit.toString());
  });

  it("circuitInput carries a valid merkle path for the member index", async () => {
    const { memberSks, idCommits } = await demo();
    const w = await buildBallotWitness({
      caseId: 7n,
      sk: memberSks[5]!,
      vote: 1,
      salt: 9n,
      idCommits,
      memberIndex: 5,
    });
    const tree = await buildMerkleTree(idCommits);
    const path = merklePath(tree, 5);
    expect(w.merkleProof.pathIndex).toEqual(path.pathIndex);
    expect(w.merkleProof.pathElements).toEqual(path.pathElements);
    const elems = w.circuitInput["path_elements"] as string[];
    const idx = w.circuitInput["path_index"] as string[];
    expect(elems.map((s) => BigInt(s))).toEqual(path.pathElements);
    expect(idx).toEqual(path.pathIndex.map((b) => b.toString()));
  });

  it("different votes or salts give different vote_commits", async () => {
    const { memberSks, idCommits } = await demo();
    const base = {
      caseId: 1n,
      sk: memberSks[0]!,
      salt: 5n,
      idCommits,
      memberIndex: 0,
    };
    const w1 = await buildBallotWitness({ ...base, vote: 0 });
    const w2 = await buildBallotWitness({ ...base, vote: 1 });
    expect(w1.voteCommit).not.toBe(w2.voteCommit);
    const w3 = await buildBallotWitness({ ...base, vote: 1, salt: 6n });
    expect(w2.voteCommit).not.toBe(w3.voteCommit);
    expect(w1.nullifier).toBe(w2.nullifier); // nullifier independent of vote/salt
  });

  it("rejects non-boolean vote, out-of-range memberIndex, non-canonical sk", async () => {
    const { memberSks, idCommits } = await demo();
    const base = {
      caseId: 1n,
      sk: memberSks[0]!,
      vote: 1 as const,
      salt: 5n,
      idCommits,
      memberIndex: 0,
    };
    // @ts-expect-error — runtime guard under test
    await expect(buildBallotWitness({ ...base, vote: 2 })).rejects.toThrow(/0 or 1/);
    await expect(
      buildBallotWitness({ ...base, memberIndex: 7 }),
    ).rejects.toThrow(/out of range/);
    await expect(
      buildBallotWitness({ ...base, sk: 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n }),
    ).rejects.toThrow(/canonical/);
  });
});

describe("buildClaimWitness (IF-3)", () => {
  const base = {
    caseId: 42n,
    sk: 44n,
    noteSecret: 0x6e6f74655f736563726574n,
    amount: 1_000_000n,
  };

  it("computes nullifier and note_commit per IF-3", async () => {
    const w = await buildClaimWitness(base);
    const nullifier = await poseidon([base.sk, base.caseId]);
    expect(w.nullifier).toBe(nullifier);
    expect(w.noteCommit).toBe(await poseidon([base.noteSecret, base.amount, nullifier]));
    expect(w.publicInputs).toEqual([42n, w.nullifier, w.noteCommit, base.amount]);
    expect(w.circuitInput).toEqual({
      case_id: "42",
      nullifier: nullifier.toString(),
      note_commit: w.noteCommit.toString(),
      amount: "1000000",
      sk: "44",
      note_secret: base.noteSecret.toString(),
    });
  });

  it("same sk gives the same nullifier for the same case; note_secret changes only the note", async () => {
    const w1 = await buildClaimWitness(base);
    const w2 = await buildClaimWitness({ ...base, noteSecret: 999n });
    expect(w2.nullifier).toBe(w1.nullifier);
    expect(w2.noteCommit).not.toBe(w1.noteCommit);
    const w3 = await buildClaimWitness({ ...base, caseId: 43n });
    expect(w3.nullifier).not.toBe(w1.nullifier);
  });

  it("rejects amount >= 2^128, negative amount and non-canonical secrets", async () => {
    await expect(buildClaimWitness({ ...base, amount: MAX_AMOUNT })).rejects.toThrow(/2\^128/);
    await expect(buildClaimWitness({ ...base, amount: -1n })).rejects.toThrow(/amount/);
    await expect(
      buildClaimWitness({
        ...base,
        sk: 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n,
      }),
    ).rejects.toThrow(/canonical/);
    await expect(buildClaimWitness({ ...base, noteSecret: FIELD_MODULUS })).rejects.toThrow(
      /canonical/,
    );
  });
});
