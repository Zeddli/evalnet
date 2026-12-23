import { z } from 'zod';

/** Strkey account address (G…). */
const accountAddress = z.string().regex(/^G[A-Z2-7]{55}$/, 'G… strkey expected');
/** Strkey secret seed (S…). */
const secretSeed = z.string().regex(/^S[A-Z2-7]{55}$/, 'S… strkey expected');
/** Soroban contract id (C…). */
const contractId = z.string().regex(/^C[A-Z2-7]{55}$/, 'C… strkey expected');

/** 32-byte private key as hex; the message never repeats the value. */
const signingKey = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, '32-byte hex key expected')
  .transform((k) => '0x' + k.replace(/^0x/, '').toLowerCase());

const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, '0x address expected');

export const envSchema = z
  .object({
    STELLAR_RPC_URL: z.url(),
    STELLAR_NETWORK_PASSPHRASE: z.string().min(1),
    CASE_MANAGER_ID: contractId,
    /** EvaluatorRegistry contract instance (envelope watcher reads x25519_pk via get_evaluator). */
    REGISTRY_ID: contractId.optional(),
    /** S… seed of the gateway account = the `gateway` address configured in CaseManager (IF-2). */
    GATEWAY_SECRET: secretSeed,
    /** G… address the x402 payments settle to (USDC). Must be the gateway account itself. */
    PAY_TO: accountAddress,
    X402_FACILITATOR_URL: z.url(),
    OZ_RELAYER_API_KEY: z.string().min(1),
    PINATA_JWT: z.string().min(1),
    /** IPFS HTTP gateway (the same variable the nodes read). */
    IPFS_GATEWAY_URL: z.string().min(1),
    /** Attestation signing keys (IF-1): 32-byte hex, 0x optional. */
    RELAYER_ED25519_SK: signingKey,
    RELAYER_SECP256K1_SK: signingKey,
    /**
     * The gateway's public https origin: job_ref.contract of every web2 case
     * (IF-1). Configured, never taken from the Host header a client controls.
     */
    PUBLIC_ORIGIN: z
      .string()
      .regex(/^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/, 'https origin expected')
      .default('https://localhost:8787'),
    /** Base Sepolia lane: the three below together, or none to leave it off. */
    BASE_RPC_URL: z.url().default('https://sepolia.base.org'),
    BASE_COMMERCE: evmAddress.optional(),
    BASE_EVALUATOR: evmAddress.optional(),
    /** Jobs paid in Circle's USDC, whose sellers may be paid on another chain. */
    BASE_USDC_COMMERCE: evmAddress.optional(),
    BASE_SELLER_ACCOUNTS: evmAddress.optional(),
    /** Settles x402 payments made on Base and Solana. */
    BASE_X402_FACILITATOR_URL: z.url().default('https://x402.org/facilitator'),
    SOLANA_RPC_URL: z.url().default('https://api.devnet.solana.com'),
    /** Pays the gas of settlements and receives the fees paid on Base; it has no other rights. */
    BASE_SETTLER_SK: signingKey.optional(),
    /** Solana lane: our escrow program there, and the key (32-byte hex seed) that pays its fees. */
    SOLANA_ESCROW: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'program address expected').optional(),
    SOLANA_SETTLER_SK: signingKey.optional(),
    /** Stellar lane: our UsdcEscrow contract. */
    STELLAR_USDC_ESCROW: contractId.optional(),
    /** "1" turns on the "Try a case" page, for callers on this machine only. */
    TRY_SAMPLES: z.enum(['0', '1']).optional(),
    DATA_DIR: z.string().min(1),
    PORT: z.coerce.number().int().positive().default(8081),
  })
  .refine(
    (c) => new Set([c.BASE_COMMERCE, c.BASE_EVALUATOR, c.BASE_SETTLER_SK].map((v) => v === undefined)).size === 1,
    'set BASE_COMMERCE, BASE_EVALUATOR and BASE_SETTLER_SK together, or none of them',
  )
  .refine(
    (c) =>
      (c.BASE_USDC_COMMERCE === undefined) === (c.BASE_SELLER_ACCOUNTS === undefined) &&
      (c.BASE_USDC_COMMERCE === undefined || c.BASE_COMMERCE !== undefined),
    'BASE_USDC_COMMERCE and BASE_SELLER_ACCOUNTS go together, and need the Base lane',
  )
  .refine(
    (c) => (c.SOLANA_ESCROW === undefined) === (c.SOLANA_SETTLER_SK === undefined),
    'set SOLANA_ESCROW and SOLANA_SETTLER_SK together, or neither',
  );
// Not .strict(): this parses the whole process.env, which always carries
// unrelated variables (PATH, HOME, ...). Unknown keys are stripped instead.

export type Config = z.infer<typeof envSchema>;

/** Root .env (repo root) is loaded once; missing file is fine (env already set). */
export function loadEnvFile(): void {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env — rely on the process environment */
  }
}

/**
 * Validate and freeze the gateway configuration. Throws a zod error listing
 * every missing/invalid variable. Never logs secret values.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return envSchema.parse(env);
}
