import { z } from 'zod';
import { tierNf } from './enums.js';

// --- encodings from docs/interfaces.md §0 / IF-1 ---
const HEX32 = /^0x[0-9a-f]{64}$/; // 32-byte hash / field element, 0x + 64 lowercase hex
const HEX_BYTES_64 = /^0x[0-9a-f]{128}$/; // ed25519 signature (64 bytes)
const HEX_BYTES_65 = /^0x[0-9a-f]{130}$/; // secp256k1 signature r||s||v (65 bytes)
const HEX_BYTES_32 = /^0x[0-9a-f]{64}$/; // ed25519 public key (32 bytes)
const EVM_ADDR = /^0x[0-9a-f]{40}$/; // EVM address, lowercase
const STELLAR_TX_HASH = /^[0-9a-f]{64}$/; // Stellar convention: no 0x
const STELLAR_STRKEY = /^C[0-9A-Z]{55}$/; // C... strkey
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // Solana program id
const EVM_DECIMAL = /^[0-9]+$/; // decimal string job id
const WEB2_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/;
const U64_MAX = 18446744073709551615n;

const uint = (max: number) => z.number().int().min(0).max(max);

/** u64 as a JSON decimal string (no float loss). */
const caseIdSchema = z
  .string()
  .regex(/^[0-9]+$/, 'case_id must be a decimal string')
  .refine((s) => BigInt(s) <= U64_MAX, 'case_id must fit u64');

const jobRefObject = z
  .object({
    chain: z.string(),
    contract: z.string(),
    job_id: z.string(),
  })
  .strict();

const countsSchema = z
  .object({
    approve: uint(65535),
    reject: uint(65535),
    abstain: uint(65535),
  })
  .strict();

const stellarSchema = z
  .object({
    network: z.literal('testnet'),
    contract: z.string().regex(STELLAR_STRKEY, 'stellar.contract must be a C... strkey'),
    ledger: uint(4294967295),
    tx_hash: z.string().regex(STELLAR_TX_HASH, 'stellar.tx_hash must be 64 lowercase hex chars without 0x'),
  })
  .strict();

const sigSchema = z
  .object({
    ed25519: z.string().regex(HEX_BYTES_64, 'sig.ed25519 must be 0x + 128 lowercase hex chars'),
    secp256k1: z.string().regex(HEX_BYTES_65, 'sig.secp256k1 must be 0x + 130 lowercase hex chars (r||s||v)'),
    ed25519_pk: z.string().regex(HEX_BYTES_32, 'sig.ed25519_pk must be 0x + 64 lowercase hex chars'),
    secp256k1_addr: z.string().regex(EVM_ADDR, 'sig.secp256k1_addr must be a lowercase 0x address'),
  })
  .strict();

/**
 * Chain-specific job_ref rules from IF-1:
 * - EVM: lowercase 0x address; Solana: base58 program id; Stellar: C... strkey;
 *   Web2: gateway origin (https://...).
 * - job_id: decimal string for EVM/Solana/Stellar; opaque string <= 64 bytes for Web2.
 */
function validateJobRef(
  att: { job_ref: { chain: string; contract: string; job_id: string } },
  ctx: z.RefinementCtx,
): void {
  const { chain, contract, job_id } = att.job_ref;
  const fail = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  switch (chain) {
    case 'base-sepolia':
      if (!EVM_ADDR.test(contract)) fail(['job_ref', 'contract'], 'EVM contract must be a lowercase 0x address');
      if (!EVM_DECIMAL.test(job_id)) fail(['job_ref', 'job_id'], 'job_id must be a decimal string for EVM');
      break;
    case 'solana-devnet':
      if (!BASE58.test(contract)) fail(['job_ref', 'contract'], 'Solana contract must be a base58 program id');
      if (!EVM_DECIMAL.test(job_id)) fail(['job_ref', 'job_id'], 'job_id must be a decimal string for Solana');
      break;
    case 'stellar-testnet':
      if (!STELLAR_STRKEY.test(contract)) fail(['job_ref', 'contract'], 'Stellar contract must be a C... strkey');
      if (!EVM_DECIMAL.test(job_id)) fail(['job_ref', 'job_id'], 'job_id must be a decimal string for Stellar');
      break;
    case 'web2':
      if (!WEB2_ORIGIN.test(contract)) fail(['job_ref', 'contract'], 'Web2 contract must be an https gateway origin');
      if (new TextEncoder().encode(job_id).length > 64) {
        fail(['job_ref', 'job_id'], 'job_id must be at most 64 bytes for Web2');
      }
      break;
    default:
      fail(['job_ref', 'chain'], `unknown chain: ${chain}`);
  }
}

/**
 * Tier/outcome consistency rules from IF-1 (part of the schema):
 * - approve + reject + abstain == n(tier) (low 4, medium 7, high 10);
 * - outcome == PASS iff approve >= 2f+1, FAIL iff reject >= 2f+1,
 *   else INCONCLUSIVE.
 * Uses the single tier table from enums.ts (tierNf).
 */
function validateCounts(
  att: { tier: 'low' | 'medium' | 'high'; outcome: string; counts: { approve: number; reject: number; abstain: number } },
  ctx: z.RefinementCtx,
): void {
  const { n, f } = tierNf(att.tier);
  const { approve, reject, abstain } = att.counts;
  const fail = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: 'custom', path, message });
  if (approve + reject + abstain !== n) {
    fail(['counts'], `counts must sum to n(tier) = ${n}, got ${approve + reject + abstain}`);
  }
  const t = 2 * f + 1;
  const expected = approve >= t ? 'PASS' : reject >= t ? 'FAIL' : 'INCONCLUSIVE';
  if (att.outcome !== expected) {
    fail(
      ['outcome'],
      `outcome must be ${expected} for approve=${approve}, reject=${reject} (threshold t = ${t})`,
    );
  }
}

const bodyObject = z
  .object({
    v: z.literal(1),
    case_id: caseIdSchema,
    job_ref: jobRefObject,
    spec_hash: z.string().regex(HEX32, 'spec_hash must be 0x + 64 lowercase hex chars'),
    deliverable_hash: z.string().regex(HEX32, 'deliverable_hash must be 0x + 64 lowercase hex chars'),
    tier: z.enum(['low', 'medium', 'high']),
    outcome: z.enum(['PASS', 'FAIL', 'INCONCLUSIVE']),
    counts: countsSchema,
    stellar: stellarSchema,
    issued_at: uint(253402300799),
  })
  .strict();

const fullObject = bodyObject.extend({ sig: sigSchema });

export const AttestationBodySchema = bodyObject.superRefine(validateJobRef).superRefine(validateCounts);
export const AttestationSchema = fullObject.superRefine(validateJobRef).superRefine(validateCounts);

export type AttestationBody = z.infer<typeof AttestationBodySchema>;
export type Attestation = z.infer<typeof AttestationSchema>;
export type AttestationSig = z.infer<typeof sigSchema>;
