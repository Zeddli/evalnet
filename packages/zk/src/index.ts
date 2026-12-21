export {
  poseidon,
  FIELD_MODULUS,
  assertCanonical,
} from "./poseidon.js";
export {
  MERKLE_DEPTH,
  MERKLE_LEAVES,
  buildMerkleTree,
  merklePath,
  evaluatePath,
  type MerkleProof,
  type MerkleTree,
} from "./merkle.js";
export { buildBallotWitness, type BallotInput, type BallotWitness } from "./witness.js";
export {
  proveBallot,
  verifyLocally,
  type ProveOptions,
  type ProveResult,
} from "./prove.js";
export {
  toFieldBytes,
  toSorobanProof,
  toSorobanVk,
  toSorobanPublicInputs,
  type Hex,
  type SorobanProof,
  type SorobanVerificationKey,
} from "./serialize.js";
