/**
 * A lane is one chain with an escrow whose jobs this gateway evaluates (IF-6).
 * Each lane checks a job before its evaluation is sold, settles it with the
 * verdict, and sends the money of a passed job on to the seller's chain.
 */
import type { Attestation, TierName } from '@evalnet/attestation';
import type { JsonStore, PayoutState, SettlementState } from './store.js';

/** Chains with an escrow, which are also those a seller can be paid on. */
export type JobChain = 'base-sepolia' | 'stellar-testnet' | 'solana-devnet';
export const CHAIN_NAMES: Record<JobChain, string> = {
  'base-sepolia': 'Base',
  'stellar-testnet': 'Stellar',
  'solana-devnet': 'Solana',
};
export const isJobChain = (chain: string | undefined): chain is JobChain =>
  chain !== undefined && Object.hasOwn(CHAIN_NAMES, chain);

export const txUrl = (chain: JobChain, tx: string): string =>
  ({
    'base-sepolia': `https://sepolia.basescan.org/tx/${tx}`,
    'stellar-testnet': `https://stellar.expert/explorer/testnet/tx/${tx}`,
    'solana-devnet': `https://explorer.solana.com/tx/${tx}?cluster=devnet`,
  })[chain];

/** The job cannot be evaluated as asked; the message is for the client. */
export class JobRefused extends Error {}

export interface JobRequest {
  contract: string;
  jobId: string;
  /** Base: the transaction in which the provider submitted. */
  submitTx?: string;
  /** Base: Solana transaction signing the delivery, when the job names a seller there. */
  deliveryTx?: string;
  specHash: string;
  deliverableHash: string;
  tier: TierName;
}

export interface JobLane {
  checkJob(req: JobRequest): Promise<void>;
  /** Settles and returns the transaction, or null when it was already settled. */
  settle(att: Attestation): Promise<string | null>;
  /** Where a passed job's money goes next, when its seller is paid on another chain. */
  payoutOf(att: Attestation): Promise<{ account: string; chain: JobChain } | undefined>;
  /** Burns the money `account` stands for; `onSent` runs before the transaction is confirmed. */
  forward(account: string, onSent: (tx: string) => void): Promise<string>;
  /** Did this transaction burn a payout of `account`? Throws while that is not certain. */
  forwarded(tx: string, account: string): Promise<boolean>;
}
export type JobLanes = Partial<Record<JobChain, JobLane>>;

/** Seed, bond, commit and reveal windows (IF-2) at 5 s a ledger, plus 10 min to settle. */
const TIME_NEEDED_S: Record<TierName, number> = {
  low: (24 + 60 + 360 + 120) * 5 + 600,
  medium: (24 + 60 + 480 + 120) * 5 + 600,
  high: (24 + 60 + 600 + 120) * 5 + 600,
};
export function checkExpiry(expiresAt: number, tier: TierName, nowMs: number): void {
  if (expiresAt - Math.floor(nowMs / 1000) < TIME_NEEDED_S[tier]) {
    throw new JobRefused(`the job expires too soon: a ${tier} evaluation needs ${TIME_NEEDED_S[tier]} s`);
  }
}

export const MAX_SETTLE_ATTEMPTS = 6;
const RETRY_BASE_MS = 15_000;

/** An error as one line; viem's full message repeats the whole call. */
export const reasonOf = (e: unknown): string =>
  ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).replace(/\s+/g, ' ').slice(0, 300);

export interface SettleDeps {
  store: JsonStore;
  lanes: JobLanes;
  log: (msg: string) => void;
  now?: () => number;
}

/**
 * Settles every due job, one at a time so nonces never collide. Attempts are
 * stored; a settlement whose answer was lost is recognised on-chain.
 */
export async function settleJobs(deps: SettleDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  for (const rec of deps.store.listDueSettlements(now())) {
    const attempts = rec.settlement!.attempts + 1;
    const chain = rec.attestation!.job_ref.chain as JobChain;
    let next: SettlementState;
    let note: string;
    let payout: PayoutState | undefined;
    try {
      const lane = deps.lanes[chain];
      if (lane === undefined) throw new Error('this chain is not configured');
      const to = await lane.payoutOf(rec.attestation!);
      if (to !== undefined) payout = { ...to, from: chain, state: 'pending', attempts: 0, next_at: 0 };
      const tx = await lane.settle(rec.attestation!);
      next = { state: 'settled', attempts, next_at: 0, ...(tx === null ? {} : { tx_hash: tx }) };
      note = tx === null ? 'was already settled' : `settled (tx ${tx})`;
    } catch (e) {
      const last = attempts >= MAX_SETTLE_ATTEMPTS;
      next = {
        state: last ? 'failed' : 'pending',
        attempts,
        next_at: last ? 0 : now() + RETRY_BASE_MS * 4 ** (attempts - 1),
      };
      note = `settle attempt ${attempts}/${MAX_SETTLE_ATTEMPTS} failed: ${reasonOf(e)}`;
    }
    deps.store.patchCase(rec.case_id, {
      settlement: next,
      ...(next.state === 'settled' && payout !== undefined ? { payout } : {}),
    });
    deps.log(`case ${rec.case_id}: ${CHAIN_NAMES[chain]} job ${rec.job_id} ${note}`);
  }
}
