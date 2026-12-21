import { writeFileSync } from 'node:fs';
import canonicalize from 'canonicalize';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { hexFromBytes } from '../src/hex.js';
import { signAttestation } from '../src/sign.js';
import type { AttestationBody } from '../src/schema.js';
import { TEST_KEYS } from './test-keys.js';

/**
 * Generates fixtures/attestation-{pass,fail,inconclusive}.json,
 * fixtures/brief-code.json and fixtures/evaluator-output.json.
 * The keys below are throwaway TEST-ONLY values (see fixtures/TEST_KEYS.md);
 * signing is deterministic, so the fixtures are reproducible byte-for-byte.
 */

const brief = {
  v: 1,
  title: 'Review the submitted TypeScript module for correctness',
  criteria: [
    {
      id: 'c1',
      text: 'Returns valid JSON matching schema S',
      must: true,
      check: 'mech',
      mech_spec: { kind: 'json_schema', schema: { type: 'object' } },
    },
    {
      id: 'c2',
      text: 'Module typechecks under TypeScript strict mode',
      must: true,
      check: 'mech',
      mech_spec: { kind: 'test_cmd', cmd: 'tsc --noEmit' },
    },
    {
      id: 'c3',
      text: 'Explains the failure handling of each exported function',
      must: false,
      check: 'llm',
    },
  ],
  format: { mime: ['application/json'], max_bytes: 1048576 },
  deadline: 1766400000,
};

// spec_hash = sha256(JCS(brief)) per IF-4; deliverable_hash = sha256(raw bytes).
const deliverableBytes = utf8ToBytes('{"summary":"all checks passed"}');
const specHash = hexFromBytes(sha256(utf8ToBytes(canonicalize(brief)!)));
const deliverableHash = hexFromBytes(sha256(deliverableBytes));

function makeBody(overrides: {
  case_id: string;
  outcome: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  counts: { approve: number; reject: number; abstain: number };
  tx: string;
}): AttestationBody {
  return {
    v: 1,
    case_id: overrides.case_id,
    job_ref: {
      chain: 'base-sepolia',
      contract: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      job_id: overrides.case_id,
    },
    spec_hash: specHash,
    deliverable_hash: deliverableHash,
    tier: 'medium',
    outcome: overrides.outcome,
    counts: overrides.counts,
    stellar: {
      network: 'testnet',
      contract: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      ledger: 123456,
      tx_hash: overrides.tx,
    },
    issued_at: 1766300000,
  };
}

const bodies: Record<string, AttestationBody> = {
  pass: makeBody({
    case_id: '42',
    outcome: 'PASS',
    counts: { approve: 5, reject: 1, abstain: 1 },
    tx: 'ab'.repeat(32),
  }),
  fail: makeBody({
    case_id: '43',
    outcome: 'FAIL',
    counts: { approve: 1, reject: 5, abstain: 1 },
    tx: 'cd'.repeat(32),
  }),
  inconclusive: makeBody({
    case_id: '44',
    outcome: 'INCONCLUSIVE',
    counts: { approve: 2, reject: 2, abstain: 3 },
    tx: 'ef'.repeat(32),
  }),
};

const fixturesDir = new URL('../../../fixtures/', import.meta.url);
const writeJson = (name: string, value: unknown) =>
  writeFileSync(new URL(name, fixturesDir), `${JSON.stringify(value, null, 2)}\n`);

writeJson('brief-code.json', brief);
writeJson('evaluator-output.json', {
  v: 1,
  case_id: '42',
  per_criterion: [
    { id: 'c1', pass: true, evidence: 'deliverable parses as a JSON object' },
    { id: 'c2', pass: true, evidence: 'tsc --noEmit exits 0' },
    { id: 'c3', pass: true, evidence: 'failure handling covered for all exports' },
  ],
  vote: 1,
  model: { family: 'claude', id: 'claude-sonnet-5-5' },
});

for (const [name, body] of Object.entries(bodies)) {
  writeJson(`attestation-${name}.json`, signAttestation(body, TEST_KEYS));
}
console.log('fixtures written:', Object.keys(bodies).join(', '), '+ brief-code.json + evaluator-output.json');
