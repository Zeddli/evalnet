import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { poseidon } from "../src/poseidon.js";
import { groth16Prove, verifyLocally } from "../src/prove.js";
import { NOTE_TREE_DEPTH, buildWithdrawWitness, notePath } from "../src/withdraw.js";

const key = (f: string) => fileURLToPath(new URL(`../../../circuits/keys/${f}`, import.meta.url));
const artifacts = { wasmPath: key("withdraw.wasm"), zkeyPath: key("withdraw.zkey") };
const vk = () => JSON.parse(readFileSync(key("withdraw_vkey.json"), "utf8"));

const AMOUNT = 2_666_666n;
const note = { noteSecret: 111n, ballotNullifier: 222n, amount: AMOUNT };
const commit = (n: typeof note) => poseidon([n.noteSecret, n.amount, n.ballotNullifier]);

async function pool() {
  const leaves = [
    await commit({ ...note, noteSecret: 1n }),
    await commit({ ...note, noteSecret: 2n }),
    await commit(note),
  ];
  return { ...note, recipient: 987654321n, leaves };
}

describe("withdraw witness", () => {
  it("builds a depth-16 path that evaluates to the root", async () => {
    const { leaves } = await pool();
    const p = await notePath(leaves, 2);
    expect(p.pathElements).toHaveLength(NOTE_TREE_DEPTH);
    let cur = leaves[2]!;
    for (let d = 0; d < NOTE_TREE_DEPTH; d++) {
      const s = p.pathElements[d]!;
      cur = p.pathIndex[d] === 0 ? await poseidon([cur, s]) : await poseidon([s, cur]);
    }
    expect(cur).toBe(p.root);
    // Every leaf sees the same root.
    expect((await notePath(leaves, 0)).root).toBe(p.root);
  });

  it("refuses a note that is not in the pool or claims another amount", async () => {
    const input = await pool();
    await expect(buildWithdrawWitness({ ...input, noteSecret: 5n })).rejects.toThrow(/not in the pool/);
    await expect(buildWithdrawWitness({ ...input, amount: AMOUNT + 1n })).rejects.toThrow(
      /not in the pool/,
    );
  });

  it("gives two notes different nullifiers even with a reused secret", async () => {
    const other = { ...note, ballotNullifier: 333n };
    const leaves = [await commit(note), await commit(other)];
    const a = await buildWithdrawWitness({ ...note, recipient: 1n, leaves });
    const b = await buildWithdrawWitness({ ...other, recipient: 1n, leaves });
    expect(a.noteNullifier).not.toBe(b.noteNullifier);
  });
});

describe("withdraw proof (canonical keys)", () => {
  it("verifies, and only for its own recipient, amount, nullifier and root", async () => {
    const w = await buildWithdrawWitness(await pool());
    const { proof, publicSignals } = await groth16Prove(w.circuitInput, artifacts);
    expect(publicSignals).toEqual(w.publicInputs.map(String));
    expect(await verifyLocally(vk(), publicSignals, proof)).toBe(true);
    for (let i = 0; i < 4; i++) {
      const changed = [...publicSignals];
      changed[i] = (BigInt(changed[i]!) + 1n).toString();
      expect(await verifyLocally(vk(), changed, proof), `input ${i}`).toBe(false);
    }
  }, 60_000);

  it("cannot be proven with a false public input", async () => {
    const w = await buildWithdrawWitness(await pool());
    for (const name of ["root", "note_nullifier", "amount"]) {
      const forged = { ...w.circuitInput, [name]: "12345" };
      await expect(groth16Prove(forged, artifacts), name).rejects.toThrow();
    }
    // A path bit outside {0,1} must not open a way around the tree.
    const bits = [...(w.circuitInput["path_index"] as string[])];
    bits[0] = "2";
    await expect(groth16Prove({ ...w.circuitInput, path_index: bits }, artifacts)).rejects.toThrow();
  }, 60_000);
});
