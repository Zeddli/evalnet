import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { FIELD_MODULUS, assertCanonical, poseidon } from "../src/poseidon.js";

function readJsonFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../fixtures/zk/${name}`, import.meta.url), "utf8"));
}

describe("poseidon (circomlib BN254)", () => {
  it("matches the known 2-input vector Poseidon([1,2])", async () => {
    const h = await poseidon([1n, 2n]);
    expect(h.toString(16)).toBe(
      "115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a",
    );
  });

  it("is not commutative", async () => {
    const a = await poseidon([1n, 2n]);
    const b = await poseidon([2n, 1n]);
    expect(a).not.toBe(b);
  });

  it("agrees with fixtures/zk/poseidon-vectors.json", async () => {
    const { vectors } = readJsonFixture("poseidon-vectors.json") as {
      vectors: { t: number; inputs: string[]; output: string }[];
    };
    expect(vectors.length).toBeGreaterThanOrEqual(12);
    for (const v of vectors) {
      const h = await poseidon(v.inputs.map((s) => BigInt(s)));
      expect(h.toString()).toBe(v.output);
    }
  });

  it("rejects 0 or >5 inputs (circomlib arity)", async () => {
    await expect(poseidon([])).rejects.toThrow(/1..5 inputs/);
    await expect(poseidon([1n, 2n, 3n, 4n, 5n, 6n])).rejects.toThrow(/1..5 inputs/);
  });

  it("FIELD_MODULUS is the BN254 scalar field r", () => {
    expect(FIELD_MODULUS.toString(16)).toBe(
      "30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001",
    );
  });

  it("assertCanonical rejects values >= r and negatives", () => {
    assertCanonical(FIELD_MODULUS - 1n);
    expect(() => assertCanonical(FIELD_MODULUS)).toThrow(/canonical/);
    expect(() => assertCanonical(-1n)).toThrow(/canonical/);
  });
});
