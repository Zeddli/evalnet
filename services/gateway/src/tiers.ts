import { briefSchema, type Brief } from '@evalnet/evaluator';
import { z } from 'zod';

/**
 * IF-6 tier table (docs/interfaces.md).
 *
 * Fees are "USDC base units, 7 decimals" per IF-6 (low 0.5, medium 1.0,
 * high 1.5). The x402 payment is settled in testnet USDC with those base
 * units. CaseManager's `fee_token` on testnet is native XLM (set at init),
 * and XLM also has 7 decimals, so `open_case` receives the SAME numeric
 * amount in XLM stroops: the buyer pays in USDC via x402 and the gateway
 * then pays the (much cheaper) XLM fee into the contract from its own
 * balance. On-chain fee ≠ revenue; it is the evaluation fee escrowed for
 * evaluator payouts.
 */
export type TierName = 'low' | 'medium' | 'high';

export interface TierInfo {
  /** IF-2 Tier enum code. */
  code: 1 | 2 | 3;
  /** Committee size n and fault tolerance f (IF-0). */
  n: 4 | 7 | 10;
  f: 1 | 2 | 3;
  /** Fee in base units (stroops): USDC for x402, XLM for open_case. */
  feeBaseUnits: '5000000' | '10000000' | '15000000';
}

export const TIERS: Record<TierName, TierInfo> = {
  low: { code: 1, n: 4, f: 1, feeBaseUnits: '5000000' },
  medium: { code: 2, n: 7, f: 2, feeBaseUnits: '10000000' },
  high: { code: 3, n: 10, f: 3, feeBaseUnits: '15000000' },
};

export const DEFAULT_TIER: TierName = 'medium';

export function tierName(code: number): TierName {
  const entry = (Object.entries(TIERS) as [TierName, TierInfo][]).find(([, t]) => t.code === code);
  if (entry === undefined) throw new Error(`unknown tier code ${code}`);
  return entry[0];
}

/** Testnet USDC SAC (Stellar x402 docs, "Supported Assets"). */
export const USDC_TESTNET = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

/** x402 on Base Sepolia, offered for Base jobs. */
export const BASE_NETWORK = 'eip155:84532';
/** Circle's USDC on Base Sepolia. */
export const USDC_BASE = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
/** x402 on Solana devnet, offered for Solana jobs. */
export const SOLANA_NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
/** A tier's fee on Base and Solana, where USDC has 6 decimals instead of 7. */
export const feeIn6Decimals = (tier: TierName): string => (BigInt(TIERS[tier].feeBaseUnits) / 10n).toString();

/** A u64 in decimal. */
const jobNumber = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'decimal job id expected')
  // Runs even when the pattern failed, and BigInt would throw on that.
  .refine((v) => !/^\d+$/.test(v) || BigInt(v) < 2n ** 64n, 'job id is too large');

/** IF-6 request body for POST /v1/evaluations. Brief schema comes from @evalnet/evaluator (IF-5). */
export const evaluationRequestSchema = z
  .object({
    brief: briefSchema,
    deliverable: z
      .object({
        mime: z.string().min(1),
        bytes_b64: z.string().min(1),
      })
      .strict(),
    deliverable_url: z.string().min(1).optional(),
    tier: z.enum(['low', 'medium', 'high']).optional(),
    callback_url: z.url().optional(),
    job_ref: z.union([
      z
        .object({
          chain: z.literal('base-sepolia'),
          contract: z.string().regex(/^0x[0-9a-f]{40}$/, 'lowercase 0x address expected'),
          job_id: z.string().regex(/^(0|[1-9][0-9]{0,76})$/, 'decimal job id expected'),
          /** Transaction in which the provider submitted the deliverable. */
          submit_tx: z.string().regex(/^0x[0-9a-f]{64}$/),
          /** Solana transaction that signs the delivery, when the seller works from there. */
          delivery_tx: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/, 'base58 signature expected').optional(),
        })
        .strict(),
      z
        .object({
          chain: z.literal('stellar-testnet'),
          contract: z.string().regex(/^C[A-Z2-7]{55}$/, 'C… address expected'),
          job_id: jobNumber,
        })
        .strict(),
      z
        .object({
          chain: z.literal('solana-devnet'),
          contract: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'program address expected'),
          job_id: jobNumber,
        })
        .strict(),
      z
      .object({
        chain: z.literal('web2').optional(),
        contract: z.string().min(1).optional(),
        // Also a store key and part of a URL, hence the narrow alphabet.
        job_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
      })
      .strict(),
    ]).optional(),
    buyer_seed_commit: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
  })
  .strict();

/** Body of POST /v1/cases/:case_id/content. */
export const contentSchema = evaluationRequestSchema.pick({ brief: true, deliverable: true });

export type EvaluationRequest = z.infer<typeof evaluationRequestSchema>;

export type { Brief };
