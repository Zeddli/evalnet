/**
 * Groth16 proving via snarkjs against the team-built ballot zkey.
 */
import { groth16 } from "snarkjs";
import type { Groth16ProofJson, SnarkProofAndSignals, VerificationKeyJson } from "snarkjs";

export interface ProveOptions {
  /** build/ballot/ballot_js/ballot.wasm from circuits/test.sh */
  wasmPath: string;
  /** build/ballot.zkey from circuits/test.sh */
  zkeyPath: string;
}

export interface ProveResult {
  proof: Groth16ProofJson;
  /** decimal strings, IF-3 order. */
  publicSignals: string[];
  /** Local snarkjs verification result (sanity check before any chain use). */
  locallyVerified: boolean;
}

export async function proveBallot(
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

export type { Groth16ProofJson, VerificationKeyJson };
