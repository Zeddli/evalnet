/**
 * Claim witness construction (IF-3):
 *   nullifier   = Poseidon(sk, case_id)
 *   note_commit = Poseidon(note_secret, amount, nullifier)
 * Public inputs in IF-3 order: [case_id, nullifier, note_commit, amount].
 *
 * The winner check is on-chain (CaseManager pays only nullifiers whose
 * revealed vote won); the proof only shows knowledge of sk for the note.
 */
import { assertCanonical, poseidon } from "./poseidon.js";

export interface ClaimInput {
  /** u64 case id. */
  caseId: bigint;
  /** Claimant's private secret (same sk as ballot: nullifier binds the note to the voter). */
  sk: bigint;
  /** Note secret (payout "note" blinding factor). */
  noteSecret: bigint;
  /** Per-winner payout in token base units; must fit 128 bits (mirrors the circuit's Num2Bits(128)). */
  amount: bigint;
}

export interface ClaimWitness {
  /** IF-3 public inputs, already canonical-checked. */
  publicInputs: [bigint, bigint, bigint, bigint];
  nullifier: bigint;
  noteCommit: bigint;
  /** snarkjs wasm input (all decimal strings). */
  circuitInput: Record<string, string>;
}

/** Max amount accepted by the circuit's Num2Bits(128) range check. */
export const MAX_AMOUNT = 2n ** 128n;

export async function buildClaimWitness(input: ClaimInput): Promise<ClaimWitness> {
  assertCanonical(input.sk, "sk");
  assertCanonical(input.noteSecret, "note_secret");
  if (input.caseId < 0n || input.caseId >= 2n ** 64n) {
    throw new Error("caseId must fit u64");
  }
  if (input.amount < 0n || input.amount >= MAX_AMOUNT) {
    throw new Error(`amount must be 0 <= amount < 2^128, got ${input.amount}`);
  }

  const nullifier = await poseidon([input.sk, input.caseId]);
  const noteCommit = await poseidon([input.noteSecret, input.amount, nullifier]);

  const publicInputs: [bigint, bigint, bigint, bigint] = [
    input.caseId,
    nullifier,
    noteCommit,
    input.amount,
  ];
  publicInputs.forEach((v, i) => assertCanonical(v, `public_inputs[${i}]`));

  const circuitInput = {
    case_id: input.caseId.toString(),
    nullifier: nullifier.toString(),
    note_commit: noteCommit.toString(),
    amount: input.amount.toString(),
    sk: input.sk.toString(),
    note_secret: input.noteSecret.toString(),
  };

  return { publicInputs, nullifier, noteCommit, circuitInput };
}
