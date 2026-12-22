/**
 * Withdraw witness construction (T3 Option B, circuits/withdraw):
 *   note_commit    = Poseidon(note_secret, amount, ballot_nullifier)
 *   note_nullifier = Poseidon(note_secret, ballot_nullifier)
 * Public inputs, in order: [root, note_nullifier, recipient, amount].
 */
import { MAX_AMOUNT } from "./claim.js";
import { assertCanonical, poseidon } from "./poseidon.js";
import type { MerkleProof } from "./merkle.js";

export const NOTE_TREE_DEPTH = 16;

/** Hash of an empty subtree per level: zeros[0] = 0 (empty leaf). */
async function emptySubtrees(): Promise<bigint[]> {
  const zeros = [0n];
  for (let d = 0; d < NOTE_TREE_DEPTH; d++) {
    zeros.push(await poseidon([zeros[d]!, zeros[d]!]));
  }
  return zeros;
}

/**
 * Root and sibling path of leaf `index` in the pool's append-only note tree,
 * rebuilt from the note commitments in insertion order.
 */
export async function notePath(
  leaves: readonly bigint[],
  index: number,
): Promise<MerkleProof & { root: bigint }> {
  if (leaves.length > 2 ** NOTE_TREE_DEPTH) throw new Error("note tree: too many leaves");
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) {
    throw new Error(`note tree: leaf index out of range: ${index}`);
  }
  const zeros = await emptySubtrees();
  const pathElements: bigint[] = [];
  const pathIndex: number[] = [];
  let level = [...leaves];
  let i = index;
  for (let d = 0; d < NOTE_TREE_DEPTH; d++) {
    pathElements.push(level[i ^ 1] ?? zeros[d]!);
    pathIndex.push(i & 1);
    const next: bigint[] = [];
    for (let k = 0; k < level.length; k += 2) {
      next.push(await poseidon([level[k]!, level[k + 1] ?? zeros[d]!]));
    }
    level = next;
    i >>= 1;
  }
  return { root: level[0]!, pathElements, pathIndex };
}

export interface WithdrawInput {
  noteSecret: bigint;
  /** The nullifier of the ballot that won this note (IF-3). */
  ballotNullifier: bigint;
  /** Note amount in token base units. */
  amount: bigint;
  /** Field-element hash of the payout address (PayoutPool.recipient_hash). */
  recipient: bigint;
  /** Every note commitment in the pool, in insertion order. */
  leaves: readonly bigint[];
}

export interface WithdrawWitness {
  publicInputs: [bigint, bigint, bigint, bigint];
  noteNullifier: bigint;
  circuitInput: Record<string, string | string[]>;
}

export async function buildWithdrawWitness(input: WithdrawInput): Promise<WithdrawWitness> {
  assertCanonical(input.noteSecret, "note_secret");
  assertCanonical(input.ballotNullifier, "ballot_nullifier");
  assertCanonical(input.recipient, "recipient");
  if (input.amount <= 0n || input.amount >= MAX_AMOUNT) {
    throw new Error(`amount must be 0 < amount < 2^128, got ${input.amount}`);
  }
  const noteCommit = await poseidon([input.noteSecret, input.amount, input.ballotNullifier]);
  const index = input.leaves.indexOf(noteCommit);
  if (index === -1) throw new Error("note is not in the pool");
  const { root, pathElements, pathIndex } = await notePath(input.leaves, index);
  const noteNullifier = await poseidon([input.noteSecret, input.ballotNullifier]);
  return {
    publicInputs: [root, noteNullifier, input.recipient, input.amount],
    noteNullifier,
    circuitInput: {
      root: root.toString(),
      note_nullifier: noteNullifier.toString(),
      recipient: input.recipient.toString(),
      amount: input.amount.toString(),
      note_secret: input.noteSecret.toString(),
      ballot_nullifier: input.ballotNullifier.toString(),
      path_elements: pathElements.map(String),
      path_index: pathIndex.map(String),
    },
  };
}
