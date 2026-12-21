import { writeFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { signAttestation } from '../src/sign.js';
import { evmDigest, evmStructHash } from '../src/digests.js';
import { TEST_KEYS } from './test-keys.js';
import type { AttestationBody } from '../src/schema.js';

/**
 * Cross-language vector for adapters/base (T6-H1a): signs a base-sepolia
 * attestation with the throwaway TEST keys (fixtures/TEST_KEYS.md) and
 * writes fixtures/attestation-base-vector.json. The Foundry test suite
 * (adapters/base/test/EvalNetEvaluator.t.sol) verifies this signature
 * on-chain: struct hash, signer recovery and the full ERC-8183 settle flow.
 * Signing is deterministic (RFC 6979), so the vector is byte-stable.
 */

// The lowercase 0x address the Foundry test etches MockCommerce at, so the
// on-chain job_ref.contract check (lowercase hex of `commerce`) passes.
export const VECTOR_COMMERCE = '0xa11ce0000000000000000000000000000000c0de';

const body: AttestationBody = {
  v: 1,
  case_id: '7',
  job_ref: { chain: 'base-sepolia', contract: VECTOR_COMMERCE, job_id: '7' },
  spec_hash: keccak256(utf8ToBytes('evalnet/base-vector/spec')),
  deliverable_hash: keccak256(utf8ToBytes('evalnet/base-vector/deliverable')),
  tier: 'medium',
  outcome: 'PASS',
  counts: { approve: 5, reject: 1, abstain: 1 },
  stellar: {
    network: 'testnet',
    contract: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ledger: 654321,
    tx_hash: 'cd'.repeat(32),
  },
  issued_at: 1766300100,
};

const att = signAttestation(body, TEST_KEYS);
const vector = {
  ...att,
  evm_struct_hash: evmStructHash(att),
  evm_digest: evmDigest(att),
};

const out = new URL('../../../fixtures/attestation-base-vector.json', import.meta.url);
writeFileSync(out, JSON.stringify(vector, null, 2) + '\n');
console.log(`wrote ${out.pathname}`);
console.log(`evm_struct_hash: ${vector.evm_struct_hash}`);
console.log(`evm_digest:      ${vector.evm_digest}`);
