/**
 * Real-proof sanity check against the canonical circuits/keys artifacts.
 *
 * Builds a ballot witness, proves with snarkjs via the plain-Node worker,
 * and verifies locally against circuits/keys/ballot_vkey.json.
 */
import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { groth16 } from 'snarkjs';
import {
  buildBallotWitness,
  poseidon,
  buildMerkleTree,
  proveBallot,
} from '@evalnet/zk';

const KEYS_DIR = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'circuits',
  'keys',
);

const wasmPath = path.join(KEYS_DIR, 'ballot.wasm');
const zkeyPath = path.join(KEYS_DIR, 'ballot.zkey');
const vkeyPath = path.join(KEYS_DIR, 'ballot_vkey.json');

async function keysExist(): Promise<boolean> {
  try {
    await Promise.all([readFile(wasmPath), readFile(zkeyPath), readFile(vkeyPath)]);
    return true;
  } catch {
    return false;
  }
}

describe('real ballot proof', () => {
  it(
    'builds a ballot witness, proves with canonical keys, and verifies locally',
    async () => {
      if (!(await keysExist())) {
        console.log('canonical keys missing; skipping real-proof test');
        return;
      }

      const sk = 12345n;
      const caseId = 42n;
      const salt = 99999n;
      const vote = 1;

      const idCommit = await poseidon([sk]);
      const nullifier = await poseidon([sk, caseId]);
      const tree = await buildMerkleTree([idCommit]);
      const witness = await buildBallotWitness({
        caseId,
        sk,
        vote,
        salt,
        idCommits: [idCommit],
        memberIndex: 0,
      });
      // IF-3 ballot public inputs: [case_id, committee_root, nullifier, vote_commit].
      expect(witness.publicInputs[1]).toBe(tree.root);
      expect(witness.publicInputs[2]).toBe(nullifier);

      const artifacts = { wasmPath, zkeyPath };
      const result = await proveBallot(
        {
          caseId,
          sk,
          vote,
          salt,
          idCommits: [idCommit],
          memberIndex: 0,
        },
        artifacts,
      );

      // Independently verify the raw snarkjs proof against the vkey.
      const raw = (await groth16.fullProve(
        witness.circuitInput,
        wasmPath,
        zkeyPath,
      )) as { proof: { pi_a: [string, string, string]; pi_b: [[string, string], [string, string], [string, string]]; pi_c: [string, string, string]; protocol: string; curve: string }; publicSignals: string[] };
      const vk = JSON.parse(await readFile(vkeyPath, 'utf8'));
      const ok = await groth16.verify(vk, raw.publicSignals, raw.proof);
      expect(ok).toBe(true);

      // Confirm Soroban serialization produces the expected layout.
      expect(result.proof.a).toHaveLength(130); // 0x + 128 hex
      expect(result.proof.b).toHaveLength(258); // 0x + 256 hex
      expect(result.proof.c).toHaveLength(130);
      expect(result.publicInputs).toHaveLength(4);
    },
    120_000,
  );
});
