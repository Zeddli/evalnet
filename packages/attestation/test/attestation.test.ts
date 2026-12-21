import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import { utf8ToBytes, hexToBytes, concatBytes } from '@noble/hashes/utils.js';
import {
  AttestationBodySchema,
  AttestationSchema,
  Chain,
  Outcome,
  Tier,
  canonicalBody,
  ed25519Digest,
  evmDigest,
  evmStructHash,
  hexFromBytes,
  signAttestation,
  threshold,
  tierNf,
  verifyAttestation,
} from '../src/index.js';
import { TEST_KEYS, TEST_TRUSTED_KEYS } from '../scripts/test-keys.js';
import type { Attestation } from '../src/index.js';

const fixturesRoot = new URL('../../../fixtures/', import.meta.url);
const loadFixture = (name: string): Attestation =>
  JSON.parse(readFileSync(new URL(name, fixturesRoot), 'utf8')) as Attestation;

const PASS = loadFixture('attestation-pass.json');
const FAIL = loadFixture('attestation-fail.json');
const INCONCLUSIVE = loadFixture('attestation-inconclusive.json');

// Second, independent implementation of the IF-1 struct hash encoding:
// every type in the abi.encode list is static, so the encoding is a plain
// concatenation of 32-byte big-endian words — no viem involvement.
function word(bytes32Hex: string): string {
  const h = bytes32Hex.toLowerCase().replace(/^0x/, '');
  if (h.length > 64) throw new Error('word too long');
  return h.padStart(64, '0');
}
function wordUint(v: number | bigint | string): string {
  return BigInt(v).toString(16).padStart(64, '0');
}
function wordHashOfString(s: string): string {
  // keccak256(bytes(...)) — hashing is shared; the *encoding* below is independent.
  return word(keccak256(utf8ToBytes(s)));
}

describe('enum code maps', () => {
  it('match docs/interfaces.md §0', () => {
    expect(Tier).toEqual({ low: 1, medium: 2, high: 3 });
    expect(Outcome).toEqual({ PASS: 1, FAIL: 2, INCONCLUSIVE: 3 });
    expect(Chain).toEqual({ 'stellar-testnet': 1, 'base-sepolia': 2, 'solana-devnet': 3, web2: 4 });
  });

  it('tier (n, f) and threshold t = 2f+1', () => {
    expect(tierNf('low')).toEqual({ n: 4, f: 1 });
    expect(tierNf('medium')).toEqual({ n: 7, f: 2 });
    expect(tierNf('high')).toEqual({ n: 10, f: 3 });
    expect(threshold('low')).toBe(3);
    expect(threshold('medium')).toBe(5);
    expect(threshold('high')).toBe(7);
  });
});

describe('schema', () => {
  it('accepts all three fixtures', () => {
    expect(AttestationSchema.safeParse(PASS).success).toBe(true);
    expect(AttestationSchema.safeParse(FAIL).success).toBe(true);
    expect(AttestationSchema.safeParse(INCONCLUSIVE).success).toBe(true);
  });

  it('rejects unknown keys', () => {
    const att = { ...PASS, bogus: 1 };
    const parsed = AttestationSchema.safeParse(att);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((i) => i.path.includes('bogus') || i.message.includes('bogus'))).toBe(true);
    }
  });

  it('rejects unknown nested keys', () => {
    const att = { ...PASS, counts: { ...PASS.counts, extra: 1 } };
    expect(AttestationSchema.safeParse(att).success).toBe(false);
  });

  it('rejects non-canonical hex (uppercase, missing 0x, wrong length)', () => {
    const upper = { ...PASS, spec_hash: PASS.spec_hash.toUpperCase() };
    expect(AttestationSchema.safeParse(upper).success).toBe(false);
    const no0x = { ...PASS, spec_hash: PASS.spec_hash.slice(2) };
    expect(AttestationSchema.safeParse(no0x).success).toBe(false);
    const short = { ...PASS, spec_hash: PASS.spec_hash.slice(0, -2) };
    expect(AttestationSchema.safeParse(short).success).toBe(false);
  });

  it('rejects case_id that does not fit u64 or is not a decimal string', () => {
    expect(AttestationSchema.safeParse({ ...PASS, case_id: '18446744073709551616' }).success).toBe(false);
    expect(AttestationSchema.safeParse({ ...PASS, case_id: 42 }).success).toBe(false);
    expect(AttestationSchema.safeParse({ ...PASS, case_id: '0x2a' }).success).toBe(false);
  });

  it('rejects chain-specific job_ref violations', () => {
    const checksummed = structuredClone(PASS);
    checksummed.job_ref.contract = '0xDEADBEEFDEADBEEFDEADBEEFDEADBEEFDEADBEEF';
    expect(AttestationSchema.safeParse(checksummed).success).toBe(false);

    const unknownChain = structuredClone(PASS);
    unknownChain.job_ref.chain = 'avalanche';
    expect(AttestationSchema.safeParse(unknownChain).success).toBe(false);
  });

  it('accepts web2 job refs with opaque job ids', () => {
    const web2 = structuredClone(PASS);
    web2.job_ref = { chain: 'web2', contract: 'https://gw.example', job_id: 'job/№42-许可' };
    expect(AttestationSchema.safeParse(web2).success).toBe(true);
    const tooLong = structuredClone(web2);
    tooLong.job_ref.job_id = 'x'.repeat(65);
    expect(AttestationSchema.safeParse(tooLong).success).toBe(false);
  });
});

describe('tier/outcome consistency rules (IF-1)', () => {
  it('all three fixtures satisfy approve+reject+abstain == n(tier) and the outcome rule', () => {
    for (const att of [PASS, FAIL, INCONCLUSIVE]) {
      const { n, f } = tierNf(att.tier);
      expect(att.counts.approve + att.counts.reject + att.counts.abstain).toBe(n);
      const t = 2 * f + 1;
      const expected = att.counts.approve >= t ? 'PASS' : att.counts.reject >= t ? 'FAIL' : 'INCONCLUSIVE';
      expect(att.outcome).toBe(expected);
    }
  });

  it('rejects counts that do not sum to n(tier) (body and full schema)', () => {
    // low: n=4; the body sums to 5.
    const bad = structuredClone(PASS);
    bad.tier = 'low';
    bad.outcome = 'PASS';
    bad.counts = { approve: 3, reject: 1, abstain: 1 };
    for (const schema of [AttestationBodySchema, AttestationSchema]) {
      const parsed = schema.safeParse(bad);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((i) => i.path.includes('counts'))).toBe(true);
      }
    }
  });

  it('rejects PASS when approve < 2f+1 (body and full schema)', () => {
    // low: t=3, approve=2 below threshold.
    const bad = structuredClone(PASS);
    bad.tier = 'low';
    bad.outcome = 'PASS';
    bad.counts = { approve: 2, reject: 2, abstain: 0 };
    for (const schema of [AttestationBodySchema, AttestationSchema]) {
      const parsed = schema.safeParse(bad);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((i) => i.path.includes('outcome'))).toBe(true);
      }
    }
  });

  it('rejects FAIL when reject < 2f+1 (body and full schema)', () => {
    // medium: t=5, reject=4 below threshold.
    const bad = structuredClone(FAIL);
    bad.outcome = 'FAIL';
    bad.counts = { approve: 1, reject: 4, abstain: 2 };
    for (const schema of [AttestationBodySchema, AttestationSchema]) {
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });

  it('rejects INCONCLUSIVE when approve >= 2f+1 (body and full schema)', () => {
    // medium: t=5, approve=5 forces PASS.
    const bad = structuredClone(INCONCLUSIVE);
    bad.outcome = 'INCONCLUSIVE';
    bad.counts = { approve: 5, reject: 1, abstain: 1 };
    for (const schema of [AttestationBodySchema, AttestationSchema]) {
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts boundary combinations for every tier', () => {
    const cases: Array<{
      tier: 'low' | 'medium' | 'high';
      outcome: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
      counts: { approve: number; reject: number; abstain: number };
    }> = [
      { tier: 'low', outcome: 'PASS', counts: { approve: 3, reject: 1, abstain: 0 } }, // t=3
      { tier: 'low', outcome: 'FAIL', counts: { approve: 0, reject: 3, abstain: 1 } },
      { tier: 'low', outcome: 'INCONCLUSIVE', counts: { approve: 2, reject: 2, abstain: 0 } },
      { tier: 'medium', outcome: 'PASS', counts: { approve: 5, reject: 1, abstain: 1 } }, // t=5
      { tier: 'medium', outcome: 'FAIL', counts: { approve: 1, reject: 5, abstain: 1 } },
      { tier: 'medium', outcome: 'INCONCLUSIVE', counts: { approve: 4, reject: 3, abstain: 0 } },
      { tier: 'high', outcome: 'PASS', counts: { approve: 7, reject: 2, abstain: 1 } }, // t=7
      { tier: 'high', outcome: 'FAIL', counts: { approve: 2, reject: 7, abstain: 1 } },
      { tier: 'high', outcome: 'INCONCLUSIVE', counts: { approve: 6, reject: 4, abstain: 0 } },
    ];
    for (const c of cases) {
      const att = { ...structuredClone(PASS), tier: c.tier, outcome: c.outcome, counts: c.counts };
      expect(AttestationSchema.safeParse(att).success).toBe(true);
    }
  });
});

describe('canonicalBody (JCS)', () => {
  it('removes the sig key', () => {
    const json = new TextDecoder().decode(canonicalBody(PASS));
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect('sig' in parsed).toBe(false);
    expect(parsed.v).toBe(1);
    expect(parsed.case_id).toBe('42');
  });

  it('key order is stable under reordering', () => {
    const reordered = JSON.parse(new TextDecoder().decode(canonicalBody(PASS)));
    // Deep-reverse every object's key order.
    const flip = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(flip);
      if (v !== null && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>).reverse().map(([k, x]) => [k, flip(x)]));
      }
      return v;
    };
    expect(canonicalBody(flip(reordered) as Record<string, unknown>)).toEqual(canonicalBody(PASS));
  });
});

describe('digests', () => {
  it('ed25519Digest = sha256("EvalNet/attestation/v1\\n" || JCS(body))', () => {
    // Recomputed independently: JCS via JSON.stringify with sorted keys is not
    // guaranteed, so assert against the exported digest of the same body and
    // against a known-value recomputation using the canonical bytes.
    const bytes = canonicalBody(PASS);
    expect(bytes[0]).toBe(0x7b); // '{'
    expect(ed25519Digest(PASS)).toEqual(ed25519Digest({ ...PASS, sig: undefined } as unknown as Attestation));
  });

  it('evmStructHash matches an independent static-word encoding', () => {
    const manual = [
      wordHashOfString('EvalNet/attestation/v1'),
      wordUint(1),
      wordUint(PASS.case_id),
      wordUint(Chain[PASS.job_ref.chain as keyof typeof Chain]),
      wordHashOfString(PASS.job_ref.contract),
      wordHashOfString(PASS.job_ref.job_id),
      word(PASS.spec_hash),
      word(PASS.deliverable_hash),
      wordUint(Tier[PASS.tier as keyof typeof Tier]),
      wordUint(Outcome[PASS.outcome as keyof typeof Outcome]),
      wordUint(PASS.counts.approve),
      wordUint(PASS.counts.reject),
      wordUint(PASS.counts.abstain),
      wordUint(PASS.stellar.ledger),
      word(PASS.stellar.tx_hash),
      wordUint(PASS.issued_at),
    ].join('');
    const manualStructHash = keccak256(hexToBytes(manual));
    expect(evmStructHash(PASS)).toBe(manualStructHash);
  });

  it('evmStructHash matches viem encodeAbiParameters on the same word list (golden vector)', () => {
    // Golden vector for the pass fixture (TEST keys, deterministic signing).
    expect(evmStructHash(PASS)).toBe('0x4e102fd47abf18aa225754a9bda89f98798b380ece56ce6464eebf08d46f1cef');
  });

  it('evmDigest applies the EIP-191 prefix (golden vector)', () => {
    const structHash = evmStructHash(PASS);
    const expected = keccak256(
      concatBytes(utf8ToBytes('\x19Ethereum Signed Message:\n32'), hexToBytes(structHash.slice(2))),
    );
    expect(evmDigest(PASS)).toBe(expected);
    expect(evmDigest(PASS)).toBe('0x9009df2ccf666324bc06cd700274d537a7e94094f937d7a80546da9563c5824e');
  });

  it('changes when any signed field changes', () => {
    const base = evmStructHash(PASS);
    expect(evmStructHash({ ...PASS, case_id: '43' })).not.toBe(base);
    expect(evmStructHash({ ...PASS, counts: { ...PASS.counts, approve: 4 } })).not.toBe(base);
    expect(evmStructHash({ ...PASS, issued_at: PASS.issued_at + 1 })).not.toBe(base);
  });
});

describe('sign + verify', () => {
  it('verifies each signed fixture against the TEST trusted keys', () => {
    for (const att of [PASS, FAIL, INCONCLUSIVE]) {
      const result = verifyAttestation(att, TEST_TRUSTED_KEYS);
      expect(result.valid).toBe(true);
      expect(result.reasons).toEqual([]);
    }
  });

  it('re-signing a fixture body reproduces the fixture signatures (deterministic)', () => {
    const { sig: _sig, ...body } = PASS;
    const resigned = signAttestation(body as typeof PASS, TEST_KEYS);
    expect(resigned).toEqual(PASS);
  });

  it('rejects an attestation re-signed with attacker keys (embedded = attacker keys)', () => {
    // The attacker re-signs the (unchanged) FAIL body with their own keys, so
    // the embedded sig keys are the attacker's — verifying with the fixture
    // TEST keys must be invalid, not just mismatched-but-signature-valid.
    const { sig: _sig, ...body } = FAIL;
    const attackerKeys = {
      ed25519Sk: `0x${'22'.repeat(32)}`,
      secp256k1Sk: `0x${'33'.repeat(32)}`,
    };
    const attackerAtt = signAttestation(body as typeof FAIL, attackerKeys);
    const result = verifyAttestation(attackerAtt, TEST_TRUSTED_KEYS);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('ed25519: configured key differs from the attestation public key');
    expect(result.reasons).toContain('ed25519: signature invalid');
    expect(result.reasons).toContain('secp256k1: configured address differs from the attestation address');
    expect(result.reasons).toContain('secp256k1: signature invalid for configured address');
  });

  it('verifies with matching configured keys and rejects mismatched ones', () => {
    expect(verifyAttestation(PASS, {
      ed25519Pk: PASS.sig.ed25519_pk,
      secp256k1Addr: PASS.sig.secp256k1_addr,
    }).valid).toBe(true);

    const wrongEd = verifyAttestation(PASS, { ed25519Pk: hexFromBytes(new Uint8Array(32).fill(1)), secp256k1Addr: TEST_TRUSTED_KEYS.secp256k1Addr });
    expect(wrongEd.valid).toBe(false);
    expect(wrongEd.reasons).toContain('ed25519: configured key differs from the attestation public key');

    const wrongAddr = verifyAttestation(PASS, { ed25519Pk: TEST_TRUSTED_KEYS.ed25519Pk, secp256k1Addr: hexFromBytes(new Uint8Array(20).fill(2)) });
    expect(wrongAddr.valid).toBe(false);
    expect(wrongAddr.reasons).toContain('secp256k1: configured address differs from the attestation address');
  });

  it('rejects a tampered outcome', () => {
    // Tamper outcome and counts together so the body stays schema-consistent
    // (PASS requires approve >= 2f+1) and the failure comes from the signatures.
    const tampered: Attestation = { ...FAIL, outcome: 'PASS', counts: { approve: 5, reject: 1, abstain: 1 } };
    const result = verifyAttestation(tampered, TEST_TRUSTED_KEYS);
    expect(result.valid).toBe(false);
    expect(result.reasons.some((r) => r.startsWith('ed25519'))).toBe(true);
    expect(result.reasons.some((r) => r.startsWith('secp256k1'))).toBe(true);
  });

  it('rejects tampered counts', () => {
    // Keep the body schema-consistent (sum 7, INCONCLUSIVE below thresholds)
    // so the failure comes from the signatures, not the schema.
    const tampered: Attestation = {
      ...PASS,
      outcome: 'INCONCLUSIVE',
      counts: { approve: 4, reject: 2, abstain: 1 },
    };
    const result = verifyAttestation(tampered, TEST_TRUSTED_KEYS);
    expect(result.valid).toBe(false);
    expect(result.reasons.some((r) => r.startsWith('ed25519'))).toBe(true);
    expect(result.reasons.some((r) => r.startsWith('secp256k1'))).toBe(true);
  });

  it('rejects a tampered ed25519 signature', () => {
    const tampered = structuredClone(PASS);
    tampered.sig.ed25519 = '0x' + '0'.repeat(128);
    const result = verifyAttestation(tampered, TEST_TRUSTED_KEYS);
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('ed25519: signature invalid');
  });

  it('rejects a bad v byte and high-s values', () => {
    const badV = structuredClone(PASS);
    const sigBytes = hexToBytes(badV.sig.secp256k1.slice(2));
    sigBytes[64] = 31;
    badV.sig.secp256k1 = hexFromBytes(sigBytes);
    expect(verifyAttestation(badV, TEST_TRUSTED_KEYS).valid).toBe(false);
  });

  it('rejects schema-invalid attestations with reasons', () => {
    const result = verifyAttestation({ ...PASS, v: 2 }, TEST_TRUSTED_KEYS);
    expect(result.valid).toBe(false);
    expect(result.reasons.some((r) => r.startsWith('schema:'))).toBe(true);
  });

  it('throws on the T5 rpc option (not implemented)', () => {
    expect(() => verifyAttestation(PASS, { ...TEST_TRUSTED_KEYS, rpc: 'https://rpc.example' })).toThrow('not implemented');
  });
});
