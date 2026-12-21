/**
 * Ballot witness construction (IF-3):
 *   id_commit   = Poseidon(sk)
 *   nullifier   = Poseidon(sk, case_id)
 *   vote_commit = Poseidon(vote, salt, nullifier)
 * Public inputs in IF-3 order: [case_id, committee_root, nullifier, vote_commit].
 */
import { assertCanonical, poseidon } from "./poseidon.js";
import {
  MERKLE_DEPTH,
  buildMerkleTree,
  evaluatePath,
  merklePath,
  type MerkleProof,
} from "./merkle.js";

export interface BallotInput {
  /** u64 case id. */
  caseId: bigint;
  /** Voter's private secret. */
  sk: bigint;
  /** 0 or 1. */
  vote: 0 | 1;
  /** Random salt for vote_commit. */
  salt: bigint;
  /** Committee members' id_commit leaves, in members[] order. */
  idCommits: bigint[];
  /** The voter's leaf index. */
  memberIndex: number;
}

export interface BallotWitness {
  /** IF-3 public inputs, already canonical-checked. */
  publicInputs: [bigint, bigint, bigint, bigint];
  idCommit: bigint;
  committeeRoot: bigint;
  nullifier: bigint;
  voteCommit: bigint;
  merkleProof: MerkleProof;
  /** snarkjs wasm input (all decimal strings). */
  circuitInput: Record<string, string | string[]>;
}

export async function buildBallotWitness(input: BallotInput): Promise<BallotWitness> {
  assertCanonical(input.sk, "sk");
  assertCanonical(input.salt, "salt");
  if (input.vote !== 0 && input.vote !== 1) throw new Error("vote must be 0 or 1");
  if (input.caseId < 0n || input.caseId >= 2n ** 64n) {
    throw new Error("caseId must fit u64");
  }
  for (const leaf of input.idCommits) assertCanonical(leaf, "id_commit");
  if (input.memberIndex < 0 || input.memberIndex >= input.idCommits.length) {
    throw new Error(`memberIndex ${input.memberIndex} out of range`);
  }

  const idCommit = await poseidon([input.sk]);
  const tree = await buildMerkleTree(input.idCommits);
  const merkleProof = merklePath(tree, input.memberIndex);
  const checked = await evaluatePath(idCommit, merkleProof);
  if (checked !== tree.root) {
    throw new Error("merkle path re-evaluation mismatch (internal error)");
  }

  const nullifier = await poseidon([input.sk, input.caseId]);
  const voteCommit = await poseidon([BigInt(input.vote), input.salt, nullifier]);

  const publicInputs: [bigint, bigint, bigint, bigint] = [
    input.caseId,
    tree.root,
    nullifier,
    voteCommit,
  ];
  publicInputs.forEach((v, i) => assertCanonical(v, `public_inputs[${i}]`));

  const circuitInput = {
    case_id: input.caseId.toString(),
    committee_root: tree.root.toString(),
    nullifier: nullifier.toString(),
    vote_commit: voteCommit.toString(),
    sk: input.sk.toString(),
    path_elements: merkleProof.pathElements.map((v) => v.toString()),
    path_index: merkleProof.pathIndex.map((v) => v.toString()),
    vote: input.vote.toString(),
    salt: input.salt.toString(),
  };

  return {
    publicInputs,
    idCommit,
    committeeRoot: tree.root,
    nullifier,
    voteCommit,
    merkleProof,
    circuitInput,
  };
}

/** Re-exported for tests / cross-checks. */
export { poseidon, MERKLE_DEPTH };
