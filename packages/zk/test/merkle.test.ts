import { describe, expect, it } from "vitest";

import {
  MERKLE_DEPTH,
  MERKLE_LEAVES,
  buildMerkleTree,
  evaluatePath,
  merklePath,
} from "../src/merkle.js";
import { poseidon } from "../src/poseidon.js";

describe("merkle (depth-4 Poseidon)", () => {
  it("empty leaves are 0 and padding is applied to 16 slots", async () => {
    const tree = await buildMerkleTree([await poseidon([1n])]);
    expect(tree.levels[0]!.length).toBe(MERKLE_LEAVES);
    for (let i = 1; i < MERKLE_LEAVES; i++) {
      expect(tree.levels[0]![i]).toBe(0n);
    }
  });

  it("two-leaf tree: first level-1 node equals Poseidon(l, r), rest are zero pairs", async () => {
    const l = await poseidon([7n]);
    const r = await poseidon([8n]);
    const tree = await buildMerkleTree([l, r]);
    expect(tree.levels[1]![0]).toBe(await poseidon([l, r]));
    const zeroPair = await poseidon([0n, 0n]);
    for (let i = 1; i < 8; i++) expect(tree.levels[1]![i]).toBe(zeroPair);
  });

  it("zero padding makes the shared prefix deterministic in leaf count", async () => {
    const leaves = [await poseidon([1n]), await poseidon([2n])];
    const t2 = await buildMerkleTree(leaves);
    const t3 = await buildMerkleTree([...leaves, await poseidon([3n])]);
    // identical first leaf pair -> identical first level-1 node
    expect(t2.levels[1]![0]).toBe(t3.levels[1]![0]);
    // but adding leaf 2 changes node 1 of level 1, hence the root
    expect(t2.levels[1]![1]).not.toBe(t3.levels[1]![1]);
    expect(t2.root).not.toBe(t3.root);
  });

  it("path verifies for every leaf of a 10-leaf (tier high) committee", async () => {
    const leaves = await Promise.all(
      Array.from({ length: 10 }, (_, i) => poseidon([BigInt(i + 100)])),
    );
    const tree = await buildMerkleTree(leaves);
    for (let i = 0; i < 10; i++) {
      const path = merklePath(tree, i);
      expect(path.pathElements.length).toBe(MERKLE_DEPTH);
      expect(path.pathIndex.length).toBe(MERKLE_DEPTH);
      await expect(evaluatePath(leaves[i]!, path)).resolves.toBe(tree.root);
    }
  });

  it("rejects out-of-range leaf index and oversized trees", async () => {
    const tree = await buildMerkleTree([await poseidon([1n])]);
    expect(() => merklePath(tree, 16)).toThrow(/out of range/);
    expect(() => merklePath(tree, -1)).toThrow(/out of range/);
    const tooMany = Array.from({ length: 17 }, () => 1n);
    await expect(buildMerkleTree(tooMany)).rejects.toThrow(/max 16/);
  });
});
