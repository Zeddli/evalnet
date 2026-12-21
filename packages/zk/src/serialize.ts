/**
 * Serializers producing the exact byte layouts the Soroban Groth16Verifier
 * consumes (IF-2, confirmed against soroban-examples/groth16_verifier
 * bn254_verifier tests/common/mod.rs):
 *
 *   G1 (64 B)  = x || y,                        32 B big-endian each
 *   G2 (128 B) = x.c1 || x.c0 || y.c1 || y.c0,  32 B big-endian each (EIP-197)
 *   field      = 32 B big-endian, must be < r (non-canonical rejected)
 *
 * snarkjs emits decimal affine coordinates and G2 as
 * [[x.c0, x.c1], [y.c0, y.y1]] — the c0/c1 swap below is the critical part.
 */
import { FIELD_MODULUS, assertCanonical } from "./poseidon.js";
import type { Groth16ProofJson, VerificationKeyJson } from "snarkjs";

export type Hex = string; // "0x" + even-length lowercase hex

export function beHex(v: bigint | string, bytes: number, what: string): Hex {
  const n = typeof v === "string" ? BigInt(v) : v;
  if (n < 0n) throw new Error(`${what} is negative`);
  if (n >= 1n << BigInt(8 * bytes)) throw new Error(`${what} exceeds ${bytes} bytes`);
  return (
    "0x" +
    n
      .toString(16)
      .padStart(2 * bytes, "0")
  );
}

/** 32-byte big-endian field element, canonical-checked (< r). */
export function toFieldBytes(v: bigint | string): Hex {
  const n = typeof v === "string" ? BigInt(v) : v;
  assertCanonical(n, "field element");
  return beHex(n, 32, "field element");
}

function g1Bytes(coordX: string, coordY: string): Hex {
  return (
    "0x" +
    beHex(coordX, 32, "G1.x").slice(2) +
    beHex(coordY, 32, "G1.y").slice(2)
  );
}

/** snarkjs G2 = [[x.c0, x.c1], [y.c0, y.c1]] -> x.c1||x.c0||y.c1||y.c0. */
function g2Bytes(xC0: string, xC1: string, yC0: string, yC1: string): Hex {
  return (
    "0x" +
    beHex(xC1, 32, "G2.x.c1").slice(2) +
    beHex(xC0, 32, "G2.x.c0").slice(2) +
    beHex(yC1, 32, "G2.y.c1").slice(2) +
    beHex(yC0, 32, "G2.y.c0").slice(2)
  );
}

export interface SorobanProof {
  /** 64 bytes: x||y */
  a: Hex;
  /** 128 bytes: x.c1||x.c0||y.c1||y.c0 */
  b: Hex;
  /** 64 bytes: x||y */
  c: Hex;
}

/** snarkjs proof.json -> the Groth16Proof layout (IF-2). */
export function toSorobanProof(proof: Groth16ProofJson): SorobanProof {
  const [ax, ay] = proof.pi_a;
  const [[bxC0, bxC1], [byC0, byC1]] = proof.pi_b;
  const [cx, cy] = proof.pi_c;
  return { a: g1Bytes(ax, ay), b: g2Bytes(bxC0, bxC1, byC0, byC1), c: g1Bytes(cx, cy) };
}

export interface SorobanVerificationKey {
  /** G1: x||y */
  alpha: Hex;
  /** G2: x.c1||x.c0||y.c1||y.c0 */
  beta: Hex;
  gamma: Hex;
  delta: Hex;
  /** G1 list, first entry is the constant term vk_x0. */
  ic: Hex[];
}

/** snarkjs verification_key.json -> the VerificationKey layout (IF-2). */
export function toSorobanVk(vk: VerificationKeyJson): SorobanVerificationKey {
  const [ax, ay] = vk.vk_alpha_1;
  const [[bxC0, bxC1], [byC0, byC1]] = vk.vk_beta_2;
  const [[gxC0, gxC1], [gyC0, gyC1]] = vk.vk_gamma_2;
  const [[dxC0, dxC1], [dyC0, dyC1]] = vk.vk_delta_2;
  return {
    alpha: g1Bytes(ax, ay),
    beta: g2Bytes(bxC0, bxC1, byC0, byC1),
    gamma: g2Bytes(gxC0, gxC1, gyC0, gyC1),
    delta: g2Bytes(dxC0, dxC1, dyC0, dyC1),
    ic: vk.IC.map(([x, y]) => g1Bytes(x, y)),
  };
}

/** Public inputs (IF-3 order) as canonical BytesN<32> hex strings. */
export function toSorobanPublicInputs(publicSignals: string[]): Hex[] {
  return publicSignals.map((s) => toFieldBytes(BigInt(s)));
}

export { FIELD_MODULUS };
