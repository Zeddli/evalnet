// Minimal ambient declarations. circomlibjs ships no types; snarkjs 0.8.1
// ships none either. We only use the small surface below.

declare module "circomlibjs" {
  export type FieldElement = bigint | { toString(radix?: number): string };

  export interface PoseidonInstance {
    /** Raw Poseidon hash; returns an opaque field element. */
    (inputs: Array<bigint | number | FieldElement>): FieldElement;
    /** BN254 field utilities (F.toObject converts to a plain bigint). */
    F: {
      toObject(e: FieldElement): bigint;
      e(v: bigint | number | string): FieldElement;
    };
  }

  export function buildPoseidon(): Promise<PoseidonInstance>;
}

declare module "snarkjs" {
  export interface Groth16ProofJson {
    pi_a: [string, string, string];
    pi_b: [[string, string], [string, string], [string, string]];
    pi_c: [string, string, string];
    protocol: string;
    curve: string;
  }

  export interface VerificationKeyJson {
    protocol: string;
    curve: string;
    nPublic: number;
    vk_alpha_1: [string, string, string];
    vk_beta_2: [[string, string], [string, string], [string, string]];
    vk_gamma_2: [[string, string], [string, string], [string, string]];
    vk_delta_2: [[string, string], [string, string], [string, string]];
    vk_alphabeta_12: Array<[string, string]> | unknown;
    IC: Array<[string, string, string]>;
  }

  export interface SnarkProofAndSignals {
    proof: Groth16ProofJson;
    publicSignals: string[];
  }

  export const groth16: {
    fullProve(
      input: Record<string, unknown>,
      wasmPath: string,
      zkeyPath: string,
      logger?: unknown,
    ): Promise<SnarkProofAndSignals>;
    verify(
      vkJson: VerificationKeyJson,
      publicSignals: string[],
      proof: Groth16ProofJson,
      logger?: unknown,
    ): Promise<boolean>;
  };
}
