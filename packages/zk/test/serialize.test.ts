import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { Groth16ProofJson, VerificationKeyJson } from "snarkjs";
import {
  toFieldBytes,
  toSorobanProof,
  toSorobanPublicInputs,
  toSorobanVk,
  type SorobanProof,
  type SorobanVerificationKey,
} from "../src/serialize.js";
import { FIELD_MODULUS } from "../src/poseidon.js";

const H = (hex: string) => `0x${hex}`;

describe("toFieldBytes", () => {
  it("emits 32-byte big-endian hex", () => {
    expect(toFieldBytes(1n)).toBe(
      H("0000000000000000000000000000000000000000000000000000000000000001"),
    );
    expect(toFieldBytes(0x2an)).toBe(
      H("000000000000000000000000000000000000000000000000000000000000002a"),
    );
    expect(toFieldBytes("0x2a")).toBe(toFieldBytes(42n));
  });

  it("accepts r-1 and rejects r (non-canonical is an error, never reduced)", () => {
    expect(toFieldBytes(FIELD_MODULUS - 1n)).toBe(
      H("30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000000"),
    );
    expect(() => toFieldBytes(FIELD_MODULUS)).toThrow(/canonical/);
  });

  it("rejects values wider than 32 bytes", () => {
    expect(() => toFieldBytes(1n << 256n)).toThrow(/canonical/);
  });
});

describe("soroban byte layouts (IF-2)", () => {
  // synthetic snarkjs-shaped objects with distinctive coordinates
  const proof: Groth16ProofJson = {
    pi_a: [H("a1"), H("a2"), H("1")],
    pi_b: [
      [H("10"), H("11")], // x.c0, x.c1
      [H("20"), H("21")], // y.c0, y.c1
      [H("1"), H("0")],
    ],
    pi_c: [H("c1"), H("c2"), H("1")],
    protocol: "groth16",
    curve: "bn128",
  };

  it("G1 is x||y big-endian (64 bytes)", () => {
    const p: SorobanProof = toSorobanProof(proof);
    expect(p.a).toBe(H("a1".padStart(64, "0") + "a2".padStart(64, "0")));
    expect(p.c).toBe(H("c1".padStart(64, "0") + "c2".padStart(64, "0")));
    expect(p.a.length).toBe(2 + 128);
    expect(p.c.length).toBe(2 + 128);
  });

  it("G2 is x.c1||x.c0||y.c1||y.c0 (EIP-197 order, 128 bytes)", () => {
    const p: SorobanProof = toSorobanProof(proof);
    // snarkjs pi_b is [[x.c0, x.c1],[y.c0, y.c1]]; layout must swap c0/c1
    expect(p.b).toBe(
      H(
        "11".padStart(64, "0") + "10".padStart(64, "0") +
        "21".padStart(64, "0") + "20".padStart(64, "0"),
      ),
    );
    expect(p.b.length).toBe(2 + 256);
  });

  it("vk maps alpha/IC as G1 and beta/gamma/delta as G2", () => {
    const vk: VerificationKeyJson = {
      protocol: "groth16",
      curve: "bn128",
      nPublic: 4,
      vk_alpha_1: [H("aa"), H("ab"), H("1")],
      vk_beta_2: [[H("10"), H("11")], [H("20"), H("21")], [H("1"), H("0")]],
      vk_gamma_2: [[H("30"), H("31")], [H("40"), H("41")], [H("1"), H("0")]],
      vk_delta_2: [[H("50"), H("51")], [H("60"), H("61")], [H("1"), H("0")]],
      vk_alphabeta_12: [],
      IC: [[H("01"), H("02"), H("1")], [H("03"), H("04"), H("1")]],
    };
    const s: SorobanVerificationKey = toSorobanVk(vk);
    expect(s.alpha).toBe(H("aa".padStart(64, "0") + "ab".padStart(64, "0")));
    expect(s.beta).toContain("11");
    expect(s.gamma).not.toBe(s.delta);
    expect(s.ic.length).toBe(2);
    expect(s.ic[0]).toBe(H("01".padStart(64, "0") + "02".padStart(64, "0")));
  });

  it("round-trips the committed fixture without size errors", () => {
    const fixture = readJsonFixture("ballot-fixture.json") as {
      soroban: { proof: SorobanProof; vk: SorobanVerificationKey };
      snarkjs: { publicSignals: string[] };
      if3_public_inputs: { hex: string[] };
    };
    const { soroban, snarkjs } = fixture;
    expect(soroban.proof.a.length).toBe(2 + 128);
    expect(soroban.proof.b.length).toBe(2 + 256);
    expect(soroban.proof.c.length).toBe(2 + 128);
    expect(soroban.vk.ic.length).toBe(5); // 4 public inputs + 1
    for (const pt of [soroban.vk.alpha, soroban.vk.beta, soroban.vk.gamma, soroban.vk.delta]) {
      expect(pt.length).toBe(pt === soroban.vk.alpha ? 2 + 128 : 2 + 256);
    }
    // re-serializing the committed public signals yields the stored hex
    expect(toSorobanPublicInputs(snarkjs.publicSignals)).toEqual(fixture.if3_public_inputs.hex);
  });
})

function readJsonFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../../fixtures/zk/${name}`, import.meta.url), "utf8"));
}
