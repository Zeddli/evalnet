/**
 * Base side of the gateway (IF-1, architecture §8.1): checks an ERC-8183 job
 * before an evaluation of it is sold, and settles the job with the signed
 * verdict afterwards.
 *
 * The job must commit to its brief: `description` contains
 * `evalnet-spec:<spec_hash>`, written by the client when the job is created.
 * Without that, a provider could have its work judged against an easier brief.
 */
import type { Attestation } from '@evalnet/attestation';
import { Chain, Outcome, Tier, type TierName } from '@evalnet/attestation';
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  parseAbi,
  parseEventLogs,
  TransactionReceiptNotFoundError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { checkDelivery, deliveryMemo, DeliveryRefused, namedSeller, SOLANA_RPC } from './solana.js';
import type { JsonStore, SettlementState } from './store.js';

export const commerceAbi = parseAbi([
  'struct Job { uint256 id; address client; address provider; address evaluator; string description; uint256 budget; uint256 expiredAt; uint8 status; address hook; }',
  'function getJob(uint256 jobId) view returns (Job)',
  'event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable)',
]);
export const evaluatorAbi = parseAbi([
  'struct Attestation { uint8 v; uint64 caseId; uint8 chain; string jobContract; string jobId; bytes32 specHash; bytes32 deliverableHash; uint8 tier; uint8 outcome; uint16 approve; uint16 reject; uint16 abstain; uint32 ledger; bytes32 stellarTxHash; uint64 issuedAt; }',
  'function settle(address commerce, Attestation a, bytes sig)',
  'function isSettled(address commerce, uint256 jobId) view returns (bool)',
  'error UnsupportedChain(uint8 chain)',
  'error UnsupportedAttestationVersion(uint8 v)',
  'error InvalidOutcome(uint8 outcome)',
  'error InvalidJobId()',
  'error JobContractMismatch()',
  'error NotJobEvaluator(address evaluator)',
  'error JobNotSubmitted(uint8 status)',
  'error JobExpired(uint256 expiredAt)',
  'error DeliverableHashMismatch()',
  'error AlreadySettled()',
  'error InvalidSignatureLength(uint256 length)',
  'error WrongSigner(address recovered, address expected)',
]);

const JOB_SUBMITTED = 2;
/** Seed, bond, commit and reveal windows (IF-2) at 5 s a ledger, plus 10 min to settle. */
const TIME_NEEDED_S: Record<TierName, number> = {
  low: (24 + 60 + 360 + 120) * 5 + 600,
  medium: (24 + 60 + 480 + 120) * 5 + 600,
  high: (24 + 60 + 600 + 120) * 5 + 600,
};
export const MAX_SETTLE_ATTEMPTS = 6;
const RETRY_BASE_MS = 15_000;

/** The job cannot be evaluated as asked; the message is for the client. */
export class JobRefused extends Error {}

export interface BaseJobRequest {
  contract: string;
  jobId: string;
  submitTx: string;
  /** Solana transaction signing the delivery; needed when the job names a seller there. */
  deliveryTx?: string;
  specHash: string;
  deliverableHash: string;
  tier: TierName;
}

export interface BaseGateway {
  checkJob(req: BaseJobRequest): Promise<void>;
  /** Settles and returns the transaction, or null when it was already settled. */
  settle(att: Attestation): Promise<string | null>;
}

export function createBaseGateway(opts: {
  rpcUrl: string;
  commerce: string;
  evaluator: string;
  settlerSk: string;
  solanaRpcUrl?: string;
  now?: () => number;
}): BaseGateway {
  const commerce = opts.commerce as Address;
  const evaluator = opts.evaluator as Address;
  const transport = http(opts.rpcUrl, { timeout: 20_000 });
  const reader = createPublicClient({ chain: baseSepolia, transport });
  const account = privateKeyToAccount(opts.settlerSk as Hex);
  const wallet = createWalletClient({ account, chain: baseSepolia, transport });

  return {
    async checkJob(req) {
      if (req.contract !== opts.commerce.toLowerCase()) {
        throw new JobRefused(`job_ref.contract must be ${opts.commerce.toLowerCase()}`);
      }
      const jobId = BigInt(req.jobId);
      const job = await reader.readContract({
        address: commerce,
        abi: commerceAbi,
        functionName: 'getJob',
        args: [jobId],
      });
      if (job.id !== jobId || jobId === 0n) throw new JobRefused('the job does not exist');
      if (job.evaluator.toLowerCase() !== opts.evaluator.toLowerCase()) {
        throw new JobRefused(`the job's evaluator must be ${opts.evaluator}`);
      }
      if (job.status !== JOB_SUBMITTED) throw new JobRefused('the job has no submission to evaluate');
      const secondsLeft = Number(job.expiredAt) - Math.floor((opts.now ?? Date.now)() / 1000);
      if (secondsLeft < TIME_NEEDED_S[req.tier]) {
        throw new JobRefused(
          `the job expires too soon: a ${req.tier} evaluation needs ${TIME_NEEDED_S[req.tier]} s`,
        );
      }
      // All of them: a second, different commitment would make it ambiguous.
      const specs = job.description.match(/evalnet-spec:\S*/g) ?? [];
      if (specs.length !== 1 || specs[0] !== `evalnet-spec:${req.specHash}`) {
        throw new JobRefused(
          `the job description must contain evalnet-spec:<spec_hash> exactly once; this brief is ${req.specHash}`,
        );
      }

      const receipt = await reader
        .getTransactionReceipt({ hash: req.submitTx as Hex })
        .catch((e: unknown) => {
          if (e instanceof TransactionReceiptNotFoundError) {
            throw new JobRefused('job_ref.submit_tx was not found');
          }
          throw e;
        });
      const submitted = parseEventLogs({
        abi: commerceAbi,
        eventName: 'JobSubmitted',
        logs: receipt.logs,
      }).filter(
        (l) => l.address.toLowerCase() === opts.commerce.toLowerCase() && l.args.jobId === jobId,
      );
      if (submitted.length !== 1) throw new JobRefused('job_ref.submit_tx did not submit this job');
      if (submitted[0]!.args.deliverable !== req.deliverableHash) {
        throw new JobRefused('the deliverable is not the one submitted on-chain');
      }

      try {
        const seller = namedSeller(job.description);
        if (seller === undefined) {
          if (req.deliveryTx !== undefined) throw new JobRefused('the job names no seller on Solana');
          return;
        }
        if (req.deliveryTx === undefined) {
          throw new JobRefused('the job names a seller on Solana: job_ref.delivery_tx is required');
        }
        await checkDelivery({
          rpcUrl: opts.solanaRpcUrl ?? SOLANA_RPC,
          tx: req.deliveryTx,
          seller,
          memo: deliveryMemo(req.contract, req.jobId, req.deliverableHash),
        });
      } catch (e) {
        if (e instanceof DeliveryRefused) throw new JobRefused(e.message);
        throw e;
      }
    },

    async settle(att) {
      const jobId = BigInt(att.job_ref.job_id);
      if (await isSettled(jobId)) return null;
      const { request } = await reader.simulateContract({
        account,
        address: evaluator,
        abi: evaluatorAbi,
        functionName: 'settle',
        args: [
          commerce,
          {
            v: att.v,
            caseId: BigInt(att.case_id),
            chain: Chain[att.job_ref.chain as keyof typeof Chain],
            jobContract: att.job_ref.contract,
            jobId: att.job_ref.job_id,
            specHash: att.spec_hash as Hex,
            deliverableHash: att.deliverable_hash as Hex,
            tier: Tier[att.tier],
            outcome: Outcome[att.outcome],
            approve: att.counts.approve,
            reject: att.counts.reject,
            abstain: att.counts.abstain,
            ledger: att.stellar.ledger,
            stellarTxHash: `0x${att.stellar.tx_hash}`,
            issuedAt: BigInt(att.issued_at),
          },
          att.sig.secp256k1 as Hex,
        ],
      });
      const hash = await wallet.writeContract(request);
      const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 60_000 });
      if (receipt.status !== 'success') throw new Error(`settle transaction ${hash} reverted`);
      return hash;
    },
  };

  function isSettled(jobId: bigint): Promise<boolean> {
    return reader.readContract({
      address: evaluator,
      abi: evaluatorAbi,
      functionName: 'isSettled',
      args: [commerce, jobId],
    });
  }
}

export interface SettleDeps {
  store: JsonStore;
  base: BaseGateway;
  log: (msg: string) => void;
  now?: () => number;
}

/**
 * Settles every due Base job, one at a time so nonces never collide. Attempts
 * are stored; a settlement whose answer was lost is recognised on-chain.
 */
export async function settleJobs(deps: SettleDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  for (const rec of deps.store.listDueSettlements(now())) {
    const attempts = rec.settlement!.attempts + 1;
    let next: SettlementState;
    let note: string;
    try {
      const tx = await deps.base.settle(rec.attestation!);
      next = { state: 'settled', attempts, next_at: 0, ...(tx === null ? {} : { tx_hash: tx }) };
      note = tx === null ? 'was already settled' : `settled (tx ${tx})`;
    } catch (e) {
      const last = attempts >= MAX_SETTLE_ATTEMPTS;
      next = {
        state: last ? 'failed' : 'pending',
        attempts,
        next_at: last ? 0 : now() + RETRY_BASE_MS * 4 ** (attempts - 1),
      };
      // viem's full message repeats the whole call; the first line has the cause.
      const reason = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
      note = `settle attempt ${attempts}/${MAX_SETTLE_ATTEMPTS} failed: ${reason.replace(/\s+/g, ' ')}`;
    }
    deps.store.patchCase(rec.case_id, { settlement: next });
    deps.log(`case ${rec.case_id}: Base job ${rec.job_id} ${note}`);
  }
}
