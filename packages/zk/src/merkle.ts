/**
 * Poseidon binary Merkle tree, depth 4 (IF-3):
 *   node = Poseidon(left, right); empty leaves = 0.
 * Leaves are members' `id_commit` values in `members[]` order.
 * Maximum committee is 10 (tier high), 2^4 = 16 slots suffice.
 */
import { poseidon } from "./poseidon.js";

export const MERKLE_DEPTH = 4;
export const MERKLE_LEAVES = 1 << MERKLE_DEPTH; // 16

export interface MerkleProof {
  /** Sibling hashes per level, leaf level first. */
  pathElements: bigint[];
  /** 0 = current node is the left child at that level, 1 = right. */
  pathIndex: number[];
}

export interface MerkleTree {
  root: bigint;
  /** levels[0] = leaves (padded), levels[depth] = [root]. */
  levels: bigint[][];
}

/** Builds the tree over `leaves`, zero-padding to 16 slots. */
export async function buildMerkleTree(leaves: bigint[]): Promise<MerkleTree> {
  if (leaves.length > MERKLE_LEAVES) {
    throw new Error(`merkle: max ${MERKLE_LEAVES} leaves (depth 4), got ${leaves.length}`);
  }
  const padded = [...leaves];
  while (padded.length < MERKLE_LEAVES) padded.push(0n);

  const levels: bigint[][] = [padded];
  for (let d = 0; d < MERKLE_DEPTH; d++) {
    const prev = levels[d]!;
    const next: bigint[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(await poseidon([prev[i]!, prev[i + 1]!]));
    }
    levels.push(next);
  }
  return { root: levels[MERKLE_DEPTH]![0]!, levels };
}

/** Sibling path from leaf `index` up to the root. */
export function merklePath(tree: MerkleTree, index: number): MerkleProof {
  if (index < 0 || index >= MERKLE_LEAVES) {
    throw new Error(`merkle: leaf index out of range: ${index}`);
  }
  const pathElements: bigint[] = [];
  const pathIndex: number[] = [];
  let i = index;
  for (let d = 0; d < MERKLE_DEPTH; d++) {
    const level = tree.levels[d]!;
    const sibling = i % 2 === 0 ? i + 1 : i - 1;
    pathElements.push(level[sibling]!);
    pathIndex.push(i % 2);
    i >>= 1;
  }
  return { pathElements, pathIndex };
}

/** Reference evaluation of a path (mirrors the circuit's MerkleRoot). */
export async function evaluatePath(
  leaf: bigint,
  proof: MerkleProof,
): Promise<bigint> {
  let cur = leaf;
  for (let d = 0; d < MERKLE_DEPTH; d++) {
    const bit = proof.pathIndex[d]!;
    const sib = proof.pathElements[d]!;
    cur = bit === 0 ? await poseidon([cur, sib]) : await poseidon([sib, cur]);
  }
  return cur;
}
