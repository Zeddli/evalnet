/**
 * Evaluator node configuration (docs/build-plan.md T4-H2a).
 *
 * Parsed from the process environment with zod. NODE_SECRET (the operator's
 * Stellar S… key) is validated but NEVER logged: any error message goes
 * through redact() in keystore.ts before it reaches a sink.
 */
import { z } from 'zod';

/** Soroban contract id: C + 55 chars of base32 (Stellar strkey). */
const CONTRACT_ID = z.string().regex(/^C[A-Z2-7]{55}$/, 'must be a C… contract id');
/** Stellar secret key: S + 55 chars of base32 (strkey ed25519 seed). */
const STELLAR_SECRET = z.string().regex(/^S[A-Z2-7]{55}$/, 'must be an S… secret key');

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';

const rawConfigSchema = z.object({
  STELLAR_RPC_URL: z.url(),
  STELLAR_NETWORK_PASSPHRASE: z.string().min(1),
  /** CaseManager contract instance (watched for ("case","selected")). */
  CASE_MANAGER_ID: CONTRACT_ID,
  /** EvaluatorRegistry contract instance (needed by commit phase + register). */
  REGISTRY_ID: CONTRACT_ID,
  /** PayoutPool contract instance; only node:withdraw needs it. */
  PAYOUT_POOL_ID: CONTRACT_ID.optional(),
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
  /** Model id (IF-5 model.id); unset = the backend's default model. */
  EVALNET_MODEL: z.string().min(1).optional(),
  /** Calls per LLM criterion, majority wins (default 3; 1 saves quota). */
  EVALNET_LLM_SAMPLES: z.coerce.number().int().min(1).max(9).default(3),
  /** Watch poll interval in ms. */
  POLL_MS: z.coerce.number().int().positive().default(5000),
  /** OpenZeppelin Channels API key (optional; enables relayer path). */
  OZ_RELAYER_API_KEY: z.string().optional(),
  /** OpenZeppelin Channels base URL. */
  OZ_RELAYER_BASE_URL: z
    .string()
    .url()
    .default('https://channels.openzeppelin.com/testnet'),
  /** Channels relayer HTTP timeout in ms. */
  OZ_RELAYER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  /** Friendbot URL used by the throwaway fee-payer fallback. */
  FRIENDBOT_URL: z
    .string()
    .url()
    .default('https://friendbot.stellar.org'),
  /**
   * Enable the friendbot-funded throwaway fee-payer fallback when Channels
   * is unavailable. `auto` defaults to true on Stellar testnet, false elsewhere.
   */
  THROWAWAY_FEE_PAYER_FALLBACK: z
    .enum(['true', 'false', 'auto'])
    .default('auto'),
  /** Max extra ledgers to wait before commit/reveal/claim (0 = no jitter). */
  PHASE_JITTER_LEDGER_MAX: z.coerce.number().int().nonnegative().default(0),
  /**
   * Fault drill, testnet only: cast the opposite of the judged vote, to show
   * that the committee's verdict survives a faulty judge.
   */
  EVALNET_FAULTY_JUDGE: z.enum(['0', '1']).default('0'),
});
// Not .strict(): this parses the whole process.env, which always carries
// unrelated variables (PATH, HOME, ...). Unknown keys are stripped instead.

export type Config = Omit<
  z.infer<typeof rawConfigSchema>,
  'THROWAWAY_FEE_PAYER_FALLBACK'
> & {
  THROWAWAY_FEE_PAYER_FALLBACK: boolean;
};

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = rawConfigSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new ConfigError(`invalid node configuration: ${problems}`);
  }
  const raw = parsed.data;
  if (raw.EVALNET_FAULTY_JUDGE === '1' && raw.STELLAR_NETWORK_PASSPHRASE !== TESTNET_PASSPHRASE) {
    throw new ConfigError('EVALNET_FAULTY_JUDGE works on testnet only');
  }
  const fallbackRaw = raw.THROWAWAY_FEE_PAYER_FALLBACK;
  const fallbackEnabled =
    fallbackRaw === 'true' ||
    (fallbackRaw === 'auto' &&
      raw.STELLAR_NETWORK_PASSPHRASE.includes('Test SDF Network'));
  return { ...raw, THROWAWAY_FEE_PAYER_FALLBACK: fallbackEnabled };
}
