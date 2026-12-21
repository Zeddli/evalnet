/**
 * Evaluator node configuration (docs/build-plan.md T4-H2a).
 *
 * Parsed from the process environment with zod. NODE_SECRET (the operator's
 * Stellar S… key) is validated but NEVER logged: any error message goes
 * through redact() in keystore.ts before it reaches a sink.
 */
import { z } from 'zod';
import { DEFAULT_CODEBUDDY_MODEL } from '../adapters/codebuddy.js';

/** Soroban contract id: C + 55 chars of base32 (Stellar strkey). */
const CONTRACT_ID = z.string().regex(/^C[A-Z2-7]{55}$/, 'must be a C… contract id');
/** Stellar secret key: S + 55 chars of base32 (strkey ed25519 seed). */
const STELLAR_SECRET = z.string().regex(/^S[A-Z2-7]{55}$/, 'must be an S… secret key');

export const configSchema = z
  .object({
    STELLAR_RPC_URL: z.url(),
    STELLAR_NETWORK_PASSPHRASE: z.string().min(1),
    /** CaseManager contract instance (watched for ("case","selected")). */
    CASE_MANAGER_ID: CONTRACT_ID,
    /** EvaluatorRegistry contract instance (only needed by node:register). */
    REGISTRY_ID: CONTRACT_ID.optional(),
    /** Gateway serving GET /v1/cases/:case_id/envelope (IF-6). */
    GATEWAY_URL: z.url(),
    /** IPFS HTTP gateway the ciphertext_cid is resolved against. */
    IPFS_GATEWAY_URL: z.url().default('https://ipfs.io'),
    /** Path of the node keystore JSON file (created with mode 0600). */
    NODE_KEYSTORE: z.string().min(1),
    /** Operator Stellar secret key; never logged, never persisted. */
    NODE_SECRET: STELLAR_SECRET,
    /** Public endpoint registered alongside x25519_pk (node:register). */
    NODE_ENDPOINT: z.url().or(z.literal('')).default(''),
    /** Model id for the CodeBuddy backend (IF-5 model.id). */
    EVALNET_MODEL: z.string().min(1).default(DEFAULT_CODEBUDDY_MODEL),
    /** Watch poll interval in ms. */
    POLL_MS: z.coerce.number().int().positive().default(5000),
  });
// Not .strict(): this parses the whole process.env, which always carries
// unrelated variables (PATH, HOME, ...). Unknown keys are stripped instead.

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new ConfigError(`invalid node configuration: ${problems}`);
  }
  return parsed.data;
}
