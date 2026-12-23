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
import { type Destination, PAYOUT_DOMAINS, type PayoutChain, solanaDestination } from './cctp.js';
import { checkDelivery, deliveryMemo, DeliveryRefused, namedSeller, SOLANA_RPC } from './solana.js';
import type { JsonStore, PayoutState, SettlementState } from './store.js';

export const commerceAbi = parseAbi([
  'struct Job { uint256 id; address client; address provider; address evaluator; string description; uint256 budget; uint256 expiredAt; uint8 status; address hook; }',
  'function getJob(uint256 jobId) view returns (Job)',
  'event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable)',
]);
export const sellerAbi = parseAbi([
  'struct Destination { uint32 domain; bytes32 mintRecipient; bytes32 destinationCaller; uint256 maxFee; bytes hookData; }',
  'function isAccount(address account) view returns (bool)',
  'function destination() view returns (Destination)',
  'function forward()',
  'event Forwarded(uint256 amount, uint256 maxFee)',
  'error NothingToForward(uint256 balance, uint256 maxFee)',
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
/** Blocks searched for a burn somebody else sent; Base makes one every 2 s. */
const LOG_RANGE = 4_500n;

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
  /** Where a passed job's money goes next, when its provider is paid on another chain. */
  payoutOf(att: Attestation): Promise<{ account: string; chain: PayoutChain } | undefined>;
  /** Burns what a seller account holds; `onSent` runs before the transaction is confirmed. */
  forward(account: string, onSent: (tx: string) => void): Promise<string>;
  /** Did this transaction burn a payout? */
  forwarded(tx: string): Promise<boolean>;
}

export function createBaseGateway(opts: {
  rpcUrl: string;
  commerce: string;
  evaluator: string;
  /** Jobs paid in Circle's USDC, and the factory of accounts for sellers on other chains. */
  usdcCommerce?: string;
  sellerAccounts?: string;
  settlerSk: string;
  solanaRpcUrl?: string;
  now?: () => number;
}): BaseGateway {
  const commerces = [opts.commerce, opts.usdcCommerce].flatMap((c) =>
    c === undefined ? [] : [c.toLowerCase() as Address],
  );
  const evaluator = opts.evaluator as Address;
  const transport = http(opts.rpcUrl, { timeout: 20_000 });
  const reader = createPublicClient({ chain: baseSepolia, transport });
  const settler = privateKeyToAccount(opts.settlerSk as Hex);
  const wallet = createWalletClient({ account: settler, chain: baseSepolia, transport });

  return {
    async checkJob(req) {
      const commerce = commerces.find((c) => c === req.contract);
      if (commerce === undefined) {
        throw new JobRefused(`job_ref.contract must be ${commerces.join(' or ')}`);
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
        (l) => l.address.toLowerCase() === commerce && l.args.jobId === jobId,
      );
      if (submitted.length !== 1) throw new JobRefused('job_ref.submit_tx did not submit this job');
      if (submitted[0]!.args.deliverable !== req.deliverableHash) {
        throw new JobRefused('the deliverable is not the one submitted on-chain');
      }

      try {
        const seller = namedSeller(job.description);
        if (commerce === opts.usdcCommerce?.toLowerCase()) await checkPayout(job, seller);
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
      const commerce = commerceOf(att);
      if (await isSettled(commerce, jobId)) return null;
      const { request } = await reader.simulateContract({
        account: settler,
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

    async payoutOf(att) {
      const commerce = commerceOf(att);
      if (att.outcome !== 'PASS' || commerce !== opts.usdcCommerce?.toLowerCase()) return undefined;
      const { provider } = await reader.readContract({
        address: commerce,
        abi: commerceAbi,
        functionName: 'getJob',
        args: [BigInt(att.job_ref.job_id)],
      });
      const destination = await destinationOf(provider);
      const chain = destination && PAYOUT_DOMAINS[destination.domain];
      return chain && { account: provider, chain };
    },

    async forward(account, onSent) {
      const address = account as Address;
      try {
        const { request } = await reader.simulateContract({
          account: settler,
          address,
          abi: sellerAbi,
          functionName: 'forward',
        });
        const hash = await wallet.writeContract(request);
        onSent(hash);
        const receipt = await reader.waitForTransactionReceipt({ hash, timeout: 60_000 });
        if (receipt.status !== 'success') throw new Error(`forward transaction ${hash} reverted`);
        return hash;
      } catch (e) {
        if (!(e as Error).message.includes('NothingToForward')) throw e;
        // Anyone may call forward: somebody else did, or another job's payout took this one along.
        const latest = await reader.getBlockNumber();
        const logs = await reader.getContractEvents({
          address,
          abi: sellerAbi,
          eventName: 'Forwarded',
          fromBlock: latest > LOG_RANGE ? latest - LOG_RANGE : 0n,
        });
        const last = logs.at(-1);
        if (last === undefined) throw e;
        return last.transactionHash;
      }
    },

    async forwarded(tx) {
      const receipt = await reader.waitForTransactionReceipt({ hash: tx as Hex, timeout: 20_000 });
      return receipt.status === 'success';
    },
  };

  /** The contract named by a verdict we signed; it was checked before the case was opened. */
  function commerceOf(att: Attestation): Address {
    const commerce = commerces.find((c) => c === att.job_ref.contract);
    if (commerce === undefined) throw new Error(`unknown commerce contract ${att.job_ref.contract}`);
    return commerce;
  }

  /** Where a seller account pays; undefined for any other provider. */
  async function destinationOf(provider: Address): Promise<Destination | undefined> {
    const ours = await reader.readContract({
      address: opts.sellerAccounts as Address,
      abi: sellerAbi,
      functionName: 'isAccount',
      args: [provider],
    });
    if (!ours) return undefined;
    return reader.readContract({ address: provider, abi: sellerAbi, functionName: 'destination' });
  }

  /** A pass must reach the seller: more than CCTP's fee, and on Solana for a seller named there. */
  async function checkPayout(job: { provider: Address; budget: bigint }, seller?: string): Promise<void> {
    const actual = await destinationOf(job.provider);
    if (actual !== undefined && job.budget <= actual.maxFee) {
      throw new JobRefused(`the budget must be above the payout's fee limit, ${actual.maxFee}`);
    }
    if (seller === undefined) return;
    const expected = await solanaDestination(seller);
    if (
      actual?.domain !== expected.domain ||
      actual.mintRecipient !== expected.mintRecipient ||
      actual.hookData !== expected.hookData
    ) {
      throw new JobRefused(`the job's provider must be a seller account that pays ${seller} on Solana`);
    }
  }

  function isSettled(commerce: Address, jobId: bigint): Promise<boolean> {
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
    let payout: PayoutState | undefined;
    try {
      const to = await deps.base.payoutOf(rec.attestation!);
      if (to !== undefined) payout = { ...to, state: 'pending', attempts: 0, next_at: 0 };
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
    deps.store.patchCase(rec.case_id, {
      settlement: next,
      ...(next.state === 'settled' && payout !== undefined ? { payout } : {}),
    });
    deps.log(`case ${rec.case_id}: Base job ${rec.job_id} ${note}`);
  }
}
