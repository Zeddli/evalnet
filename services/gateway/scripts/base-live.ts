/**
 * Live check (NOT in CI): one job on Base Sepolia from creation to payout.
 * Creates and submits a job, buys its evaluation from the running gateway,
 * and waits until the gateway has settled the job with the signed verdict.
 *
 *   EVALNET_WALLET_SECRET=$(stellar keys secret evalnet-buyer) \
 *     pnpm -C services/gateway base:live
 */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { deliverableHashOf, specHashOf } from '@evalnet/evaluator';
import { type Address, parseEther } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { requestEvaluation } from '../src/client.js';
import { loadBaseEnv } from './base-env.js';
import { actor, submitJob } from './base-lib.js';

const walletSecret = process.env['EVALNET_WALLET_SECRET'];
if (!walletSecret) throw new Error('EVALNET_WALLET_SECRET is required');
const gatewayUrl = process.env['EVALNET_GATEWAY_URL'] ?? 'http://127.0.0.1:8787';
const lane = JSON.parse(
  readFileSync(new URL('../../../deployments/base-sepolia.json', import.meta.url), 'utf8'),
) as Record<'usdc' | 'commerce' | 'evaluator', { address: Address }>;

const env = loadBaseEnv();
const client = actor(env.rpcUrl, env.deployerSk, 2);
// The provider is a throwaway account: it only needs gas for two calls.
const provider = actor(env.rpcUrl, generatePrivateKey(), 2);
await client.send(provider.address, parseEther('0.00005'));

const brief = {
  v: 1,
  title: 'Product description for a reusable water bottle',
  criteria: [
    {
      id: 'capacity',
      text: 'The text states the capacity in millilitres',
      must: true,
      check: 'mech',
      mech_spec: { kind: 'regex', pattern: '[0-9]{3,4} ?ml' },
    },
    {
      id: 'describes-bottle',
      text: 'The text describes a reusable water bottle and gives at least one reason to buy it',
      must: true,
      check: 'llm',
    },
  ],
  format: { mime: ['text/plain'], max_bytes: 4000 },
  deadline: Math.floor(Date.now() / 1000) + 7200,
};
const work = Buffer.from(
  'The Trailmate is a reusable steel water bottle that holds 750 ml. Its double wall keeps ' +
    'drinks cold for 24 hours, and it replaces hundreds of single-use plastic bottles a year.',
);

const { jobId, submitTx } = await submitJob({
  client,
  provider,
  usdc: lane.usdc.address,
  commerce: lane.commerce.address,
  evaluator: lane.evaluator.address,
  description: `${brief.title}. evalnet-spec:${specHashOf(brief)}`,
  deliverableHash: deliverableHashOf(work),
  budget: 5_000_000n,
  expiredAt: BigInt(Math.floor(Date.now() / 1000) + 86_400),
});
console.log('job', jobId.toString(), 'submitted in', submitTx);

const res = await requestEvaluation(
  { baseUrl: gatewayUrl, walletSecret, maxPayment: 5_000_000n },
  {
    brief,
    deliverable: { mime: 'text/plain', bytes_b64: work.toString('base64') },
    tier: 'low',
    job_ref: {
      chain: 'base-sepolia',
      contract: lane.commerce.address.toLowerCase(),
      job_id: jobId.toString(),
      submit_tx: submitTx,
    },
  },
);
console.log(res.status, JSON.stringify(res.body));
const caseId = res.body['case_id'];
if (typeof caseId !== 'string') process.exit(1);

let shown = '';
for (const deadline = Date.now() + 60 * 60_000; Date.now() < deadline; await sleep(10_000)) {
  const status = (await fetch(`${gatewayUrl}/v1/evaluations/${caseId}`)
    .then((r) => r.json())
    .catch(() => ({}))) as {
    phase?: string;
    outcome?: string;
    settlement?: { state: string; tx_hash?: string };
  };
  const line = [status.phase, status.outcome, status.settlement?.state].filter(Boolean).join(' ');
  if (line !== '' && line !== shown) console.log(new Date().toISOString(), (shown = line));
  if (status.settlement?.state === 'settled') {
    const job = await client.read<{ status: number }>('AgenticCommerce', lane.commerce.address, 'getJob', [jobId]);
    const paid = await client.read<bigint>('TestUSDC', lane.usdc.address, 'balanceOf', [provider.address]);
    console.log({ settle_tx: status.settlement.tx_hash, job_status: job.status, provider_paid: paid.toString() });
    process.exit(0);
  }
  if (status.settlement?.state === 'failed' || status.phase === 'Cancelled') break;
}
console.error('the job was not settled');
process.exit(1);
