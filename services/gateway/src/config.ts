import { z } from 'zod';

/** Strkey account address (G…). */
const accountAddress = z.string().regex(/^G[A-Z2-7]{55}$/, 'G… strkey expected');
/** Strkey secret seed (S…). */
const secretSeed = z.string().regex(/^S[A-Z2-7]{55}$/, 'S… strkey expected');
/** Soroban contract id (C…). */
const contractId = z.string().regex(/^C[A-Z2-7]{55}$/, 'C… strkey expected');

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
    DATA_DIR: z.string().min(1),
    PORT: z.coerce.number().int().positive().default(8081),
  });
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
