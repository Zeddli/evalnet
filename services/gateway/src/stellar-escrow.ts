/**
 * The Stellar lane: jobs in our UsdcEscrow contract, whose sellers may be paid
 * on any of the three chains. The contract reads the verdict from CaseManager
 * itself; the gateway only sends the transactions.
 */
import { nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { bytesToHex, readContractFn } from '@evalnet/evaluator';
import { Tier } from '@evalnet/attestation';
import { hexToBytes } from 'viem';
import { type Destination, PAYOUT_DOMAINS } from './cctp.js';
import { checkExpiry, type JobLane, JobRefused } from './lanes.js';
import type { StellarSubmitter } from './stellar.js';

/** `Status` of UsdcEscrow. */
const SUBMITTED = 2;
const PASSED = 3;
/** Ledgers searched for a burn somebody else sent, about 6 hours. */
const EVENT_RANGE = 4_300;

interface EscrowJob {
  payout: ['Stellar', string] | ['Cctp', { domain: number }];
  expires_at: bigint;
  spec_hash: Uint8Array;
  deliverable_hash?: Uint8Array | null;
  tier: number;
  status: number;
}

const u64 = (v: string | bigint) => nativeToScVal(BigInt(v), { type: 'u64' });
const bytes = (v: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(v));

/** `Payout` of UsdcEscrow. CCTP counts USDC in 6 decimals, Stellar in 7. */
export function payoutScVal(to: { account: string } | Destination): xdr.ScVal {
  if ('account' in to) {
    return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), nativeToScVal(to.account, { type: 'address' })]);
  }
  const field = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  // Keys in alphabetical order, as the contract expects.
  const destination = xdr.ScVal.scvMap([
    field('destination_caller', bytes(hexToBytes(to.destinationCaller))),
    field('domain', xdr.ScVal.scvU32(to.domain)),
    field('hook_data', bytes(hexToBytes(to.hookData))),
    field('max_fee', nativeToScVal(to.maxFee * 10n, { type: 'i128' })),
    field('mint_recipient', bytes(hexToBytes(to.mintRecipient))),
  ]);
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Cctp'), destination]);
}

export function createStellarLane(opts: {
  server: Pick<rpc.Server, 'simulateTransaction' | 'getEvents' | 'getLatestLedger'>;
  passphrase: string;
  escrow: string;
  submitter: Pick<StellarSubmitter, 'invoke' | 'lookupTransaction'>;
  now?: () => number;
}): JobLane {
  const { server, escrow, submitter } = opts;
  const readJob = async (jobId: string): Promise<EscrowJob> =>
    (await readContractFn({
      server,
      networkPassphrase: opts.passphrase,
      contractId: escrow,
      fn: 'get_job',
      args: [u64(jobId)],
    })) as EscrowJob;

  return {
    async checkJob(req) {
      if (req.contract !== escrow) throw new JobRefused(`job_ref.contract must be ${escrow}`);
      const job = await readJob(req.jobId).catch((e: unknown) => {
        if ((e as Error).message.includes('Error(Contract, #1)')) throw new JobRefused('the job does not exist');
        throw e;
      });
      if (job.status !== SUBMITTED || job.deliverable_hash == null) {
        throw new JobRefused('the job has no submission to evaluate');
      }
      if (bytesToHex(job.spec_hash) !== req.specHash) {
        throw new JobRefused(`the job was created for another brief; this one is ${req.specHash}`);
      }
      if (bytesToHex(job.deliverable_hash) !== req.deliverableHash) {
        throw new JobRefused('the deliverable is not the one submitted on-chain');
      }
      if (job.tier !== Tier[req.tier]) throw new JobRefused('the job asks for another tier');
      const [kind, to] = job.payout;
      if (kind === 'Cctp' && (PAYOUT_DOMAINS[to.domain] ?? 'stellar-testnet') === 'stellar-testnet') {
        throw new JobRefused('the job pays its seller on a chain this gateway does not serve');
      }
      checkExpiry(Number(job.expires_at), req.tier, (opts.now ?? Date.now)());
    },

    async settle(att) {
      const jobId = att.job_ref.job_id;
      if ((await readJob(jobId)).status !== SUBMITTED) return null;
      return (await submitter.invoke(escrow, 'settle', [u64(jobId), u64(att.case_id)])).txHash;
    },

    async payoutOf(att) {
      if (att.outcome !== 'PASS') return undefined;
      const [kind, to] = (await readJob(att.job_ref.job_id)).payout;
      const chain = kind === 'Cctp' ? PAYOUT_DOMAINS[to.domain] : undefined;
      return chain && { account: att.job_ref.job_id, chain };
    },

    async forward(jobId, onSent) {
      if ((await readJob(jobId)).status === PASSED) {
        const sent = await submitter.invoke(escrow, 'forward', [u64(jobId)], (s) => onSent(s.signed_tx_hash));
        return sent.txHash;
      }
      // Anyone may call forward, and a job can be forwarded once: find that call.
      const { sequence } = await server.getLatestLedger();
      const topics = ['job', 'forwarded'].map((t) => xdr.ScVal.scvSymbol(t).toXDR('base64'));
      const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [escrow], topics: [topics] }];
      const { events } = await server.getEvents({ startLedger: sequence - EVENT_RANGE, filters, limit: 1000 });
      const event = events.find((e) => String((scValToNative(e.value) as unknown[])[0]) === jobId);
      if (event === undefined) throw new Error(`job ${jobId} was forwarded, but its transaction was not found`);
      return event.txHash;
    },

    async forwarded(tx, jobId) {
      const { status } = await submitter.lookupTransaction(tx);
      // Still able to land, or landed on a node that is behind: the contract knows.
      if (status === 'NOT_FOUND' && (await readJob(jobId)).status !== PASSED) {
        throw new Error(`transaction ${tx} is not visible yet`);
      }
      return status === 'SUCCESS';
    },
  };
}
