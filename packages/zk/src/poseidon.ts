/**
 * circomlib-compatible BN254 Poseidon helpers (IF-3).
 *
 * The Soroban contract uses the `soroban-poseidon` crate whose BN254
 * parameters (rounds_f = 8, rounds_p per circomlib table, t = inputs + 1)
 * match circomlib exactly; `poseidon-vectors.json` (fixtures/zk) pins the
 * cross-implementation agreement.
 */
import { buildPoseidon, type PoseidonInstance } from "circomlibjs";

let instance: Promise<PoseidonInstance> | null = null;

function poseidonP(): Promise<PoseidonInstance> {
  instance ??= buildPoseidon();
  return instance;
}

/** Poseidon over BN254, circomlib semantics: t = inputs.length + 1 (1..5 inputs). */
export async function poseidon(inputs: bigint[]): Promise<bigint> {
  if (inputs.length < 1 || inputs.length > 5) {
    throw new Error(`poseidon: circomlib supports 1..5 inputs, got ${inputs.length}`);
  }
  const p = await poseidonP();
  return p.F.toObject(p(inputs));
}

/** The BN254 scalar field modulus r. */
export const FIELD_MODULUS =
  0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

/** Throws unless 0 <= v < r (non-canonical values are rejected, never reduced). */
export function assertCanonical(v: bigint, what = "field element"): void {
  if (v < 0n || v >= FIELD_MODULUS) {
    throw new Error(`${what} is not canonical: ${v} (must be 0 <= v < r)`);
  }
}
