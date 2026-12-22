/**
 * Groth16 proving via snarkjs — the node API used by the evaluator (T4-H2)
 * and the fixture generator.
 *
 * RUNTIME CONSTRAINT (documented, load-bearing): the snarkjs JS API
 * (`groth16.fullProve`) deadlocks under tsx — its worker threads hang when
 * tsx wraps the module loader. It works under plain `node` and under vitest.
 * Never call this module through tsx (e.g. no `tsx scripts/...` importing
 * prove.ts); run snarkjs-dependent code with node/vitest, or shell out to the
 * snarkjs CLI (see scripts/make-fixtures.ts, which uses the CLI).
 */
import { groth16 } from "snarkjs";
import type { Groth16ProofJson, SnarkProofAndSignals, VerificationKeyJson } from "snarkjs";

import { buildBallotWitness, type BallotInput } from "./witness.js";
import { buildClaimWitness, type ClaimInput } from "./claim.js";
import { buildWithdrawWitness, type WithdrawInput } from "./withdraw.js";
import {
  toSorobanProof,
  toSorobanPublicInputs,
  type SorobanProof,
  type Hex,
} from "./serialize.js";

export interface ProveOptions {
  /** e.g. build/ballot/ballot_js/ballot.wasm from circuits/test.sh */
  wasmPath: string;
  /** e.g. build/ballot.zkey from circuits/test.sh */
  zkeyPath: string;
}

export interface ProveResult {
  proof: Groth16ProofJson;
  /** decimal strings, IF-3 order. */
  publicSignals: string[];
  /** Local snarkjs verification result (sanity check before any chain use). */
  locallyVerified: boolean;
}

export interface NodeProveResult {
  /** Soroban byte layout (IF-2): G1 = x||y, G2 = x.c1||x.c0||y.c1||y.c0. */
  proof: SorobanProofBytes;
  /** Public inputs as canonical BytesN<32> big-endian hex, IF-3 order. */
  publicInputs: BytesN32Hex[];
}

export type SorobanProofBytes = SorobanProof;
export type BytesN32Hex = Hex;

export type { Groth16ProofJson, VerificationKeyJson };

/**
 * Low-level snarkjs fullProve over a raw wasm circuitInput record.
 * Plain node + vitest only (see the module doc comment for the tsx deadlock).
 */
export async function groth16Prove(
  circuitInput: Record<string, string | string[]>,
  options: ProveOptions,
): Promise<ProveResult> {
  const { proof, publicSignals } = (await groth16.fullProve(
    circuitInput,
    options.wasmPath,
    options.zkeyPath,
  )) as SnarkProofAndSignals;
  return { proof, publicSignals, locallyVerified: false };
}

/** Local snarkjs verification (snarkjs.groth16.verify). */
export async function verifyLocally(
  vk: VerificationKeyJson,
  publicSignals: string[],
  proof: Groth16ProofJson,
): Promise<boolean> {
  return groth16.verify(vk, publicSignals, proof);
}

/**
 * NODE API — prove a ballot from typed IF-3 inputs and return the proof in
 * the exact Soroban byte layout the Groth16Verifier consumes, with public
 * inputs as canonical BytesN<32> hex in IF-3 order
 * [case_id, committee_root, nullifier, vote_commit].
 */
export async function proveBallot(
  input: BallotInput,
  artifacts: ProveOptions,
): Promise<NodeProveResult> {
  const witness = await buildBallotWitness(input);
  return proveWitness(witness.circuitInput, witness.publicInputs, artifacts);
}

/**
 * NODE API — prove a claim from typed IF-3 inputs. Public inputs in IF-3
 * order [case_id, nullifier, note_commit, amount].
 */
export async function proveClaim(
  input: ClaimInput,
  artifacts: ProveOptions,
): Promise<NodeProveResult> {
  const witness = await buildClaimWitness(input);
  return proveWitness(witness.circuitInput, witness.publicInputs, artifacts);
}

/**
 * NODE API — prove a private withdrawal from the payout pool. Public inputs in
 * order [root, note_nullifier, recipient, amount].
 */
export async function proveWithdraw(
  input: WithdrawInput,
  artifacts: ProveOptions,
): Promise<NodeProveResult> {
  const witness = await buildWithdrawWitness(input);
  return proveWitness(witness.circuitInput, witness.publicInputs, artifacts);
}

async function proveWitness(
  circuitInput: Record<string, string | string[]>,
  publicInputs: readonly bigint[],
  artifacts: ProveOptions,
): Promise<NodeProveResult> {
  const { proof } = await groth16Prove(circuitInput, artifacts);
  return {
    proof: toSorobanProof(proof),
    // Serialize from the witness values (same field elements as snarkjs's
    // decimal publicSignals); toSorobanPublicInputs applies the canonical check.
    publicInputs: toSorobanPublicInputs(publicInputs.map((v) => v.toString())),
  };
}
