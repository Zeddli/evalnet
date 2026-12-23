/**
 * The Base lane against the real contracts on a local anvil: the reference
 * AgenticCommerce behind its proxy, EvalNetEvaluator, and our signatures.
 * Needs `anvil` and a `forge build` of adapters/base (pnpm test:base).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { publicKeys, signAttestation, type Attestation } from '@evalnet/attestation';
import type { Address } from 'viem';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Actor, actor, deployLane, submitJob } from '../scripts/base-lib.js';
import { type BaseGateway, createBaseGateway, JobRefused } from '../src/base.js';
import { deliveryMemo, sellerTag } from '../src/solana.js';

// anvil's published development accounts
const DEPLOYER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const PROVIDER = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SETTLER = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';

const keys = { ed25519Sk: '0x' + '11'.repeat(32), secp256k1Sk: '0x' + '22'.repeat(32) };
const SPEC = '0x' + 'aa'.repeat(32);
const WORK = '0x' + 'bb'.repeat(32);
const BUDGET = 5_000_000n;

let anvil: ChildProcess;
let rpcUrl: string;
let client: Actor;
let provider: Actor;
let lane: Awaited<ReturnType<typeof deployLane>>;
let gateway: BaseGateway;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  rpcUrl = `http://127.0.0.1:${port}`;
  anvil = spawn('anvil', ['--port', String(port), '--chain-id', '84532', '--silent'], { stdio: 'inherit' });
  await new Promise<void>((resolve, reject) => {
    anvil.once('error', reject);
    anvil.once('spawn', resolve);
  });
  client = actor(rpcUrl, DEPLOYER);
  provider = actor(rpcUrl, PROVIDER);
  await vi.waitFor(() => client.reader.getChainId(), { timeout: 15_000 });
  lane = await deployLane(client, publicKeys(keys).secp256k1_addr as Address);
  gateway = gatewayWith(SETTLER);
}, 60_000);
afterAll(() => anvil?.kill());

const gatewayWith = (settlerSk: string, solanaRpcUrl?: string) =>
  createBaseGateway({
    rpcUrl,
    commerce: lane.commerce.address,
    evaluator: lane.evaluator.address,
    settlerSk,
    solanaRpcUrl,
  });

async function job(o: { description?: string; evaluator?: Address; ttl?: number } = {}) {
  const { timestamp } = await client.reader.getBlock();
  return submitJob({
    client,
    provider,
    usdc: lane.usdc.address,
    commerce: lane.commerce.address,
    evaluator: o.evaluator ?? lane.evaluator.address,
    description: o.description ?? `Write a poem. evalnet-spec:${SPEC}`,
    deliverableHash: WORK,
    budget: BUDGET,
    expiredAt: timestamp + BigInt(o.ttl ?? 86_400),
  });
}

const request = (j: { jobId: bigint; submitTx: string }) => ({
  contract: lane.commerce.address.toLowerCase(),
  jobId: j.jobId.toString(),
  submitTx: j.submitTx,
  specHash: SPEC,
  deliverableHash: WORK,
  tier: 'low' as const,
});

const verdict = (jobId: bigint, pass: boolean, signingKeys = keys): Attestation =>
  signAttestation(
    {
      v: 1,
      case_id: '42',
      job_ref: {
        chain: 'base-sepolia',
        contract: lane.commerce.address.toLowerCase(),
        job_id: jobId.toString(),
      },
      spec_hash: SPEC,
      deliverable_hash: WORK,
      tier: 'low',
      outcome: pass ? 'PASS' : 'FAIL',
      counts: pass ? { approve: 3, reject: 1, abstain: 0 } : { approve: 1, reject: 3, abstain: 0 },
      stellar: {
        network: 'testnet',
        contract: 'CCHNZTMQQGJLEQYNDYDJWRYROMJXR266TDSOPLPMQBR64ZSIWM4U7QUC',
        ledger: 6383689,
        tx_hash: '1'.repeat(64),
      },
      issued_at: 1_797_942_566,
    },
    signingKeys,
  );

const balance = (who: Address) => client.read<bigint>('TestUSDC', lane.usdc.address, 'balanceOf', [who]);
const status = async (jobId: bigint) =>
  (await client.read<{ status: number }>('AgenticCommerce', lane.commerce.address, 'getJob', [jobId])).status;

describe('settle', () => {
  it('PASS pays the provider, once', async () => {
    const j = await job();
    await gateway.checkJob(request(j));
    const before = await balance(provider.address);
    const tx = await gateway.settle(verdict(j.jobId, true));
    expect(tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await status(j.jobId)).toBe(3);
    expect((await balance(provider.address)) - before).toBe(BUDGET);

    // An answer that was lost is recognised instead of sent again.
    expect(await gateway.settle(verdict(j.jobId, true))).toBeNull();
    expect((await balance(provider.address)) - before).toBe(BUDGET);
    await expect(gateway.checkJob(request(j))).rejects.toThrow('no submission to evaluate');
  });

  it('FAIL refunds the client', async () => {
    const before = await balance(client.address);
    const j = await job();
    expect(await balance(client.address)).toBe(before);
    await gateway.settle(verdict(j.jobId, false));
    expect(await status(j.jobId)).toBe(4);
    expect((await balance(client.address)) - before).toBe(BUDGET);
  });

  it('is refused for a verdict signed by anyone else, naming the reason', async () => {
    const j = await job();
    const forged = verdict(j.jobId, true, { ...keys, secp256k1Sk: generatePrivateKey() });
    await expect(gateway.settle(forged)).rejects.toThrow('WrongSigner');
    expect(await status(j.jobId)).toBe(2);
  });
});

describe('checkJob', () => {
  const refuses = async (req: Parameters<BaseGateway['checkJob']>[0], why: string, from = gateway) => {
    const error = await from.checkJob(req).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(JobRefused);
    expect((error as Error).message).toContain(why);
  };

  it('refuses work or a brief other than what the job committed to', async () => {
    const j = await job();
    await gateway.checkJob(request(j));
    const other = '0x' + 'cc'.repeat(32);
    await refuses({ ...request(j), specHash: other }, 'evalnet-spec');
    await refuses({ ...request(j), deliverableHash: other }, 'not the one submitted');
    await refuses(request(await job({ description: 'no commitment' })), 'evalnet-spec');
    await refuses(
      request(await job({ description: `evalnet-spec:${SPEC} evalnet-spec:${other}` })),
      'exactly once',
    );
  });

  it('refuses a submission transaction of another job, or none', async () => {
    const [a, b] = [await job(), await job()];
    await refuses({ ...request(a), submitTx: b.submitTx }, 'did not submit this job');
    await refuses({ ...request(a), submitTx: '0x' + '12'.repeat(32) }, 'was not found');
  });

  it('refuses unknown jobs, other contracts, other evaluators and short expiries', async () => {
    const j = await job();
    await refuses({ ...request(j), jobId: '999' }, 'does not exist');
    await refuses({ ...request(j), jobId: '0' }, 'does not exist');
    await refuses({ ...request(j), contract: lane.usdc.address.toLowerCase() }, 'job_ref.contract');
    await refuses(request(await job({ evaluator: provider.address })), "job's evaluator");
    await refuses(request(await job({ ttl: 1800 })), 'expires too soon');
  });

  it('needs the delivery signed on Solana when the job names a seller there', async () => {
    const seller = 'Ge2pWkwUcReQTivAUFpTuazYewPEySNFfH4BPw4aBCct';
    const j = await job({ description: `evalnet-spec:${SPEC} ${sellerTag(seller)}` });
    const plain = await job();
    // A Solana RPC that knows one transaction: the seller's memo for job j.
    const memo = deliveryMemo(lane.commerce.address, j.jobId.toString(), WORK);
    const solana = createHttpServer((_req, res) => {
      const message = {
        accountKeys: [{ pubkey: seller, signer: true }],
        instructions: [{ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', parsed: memo }],
      };
      res.end(JSON.stringify({ result: { meta: { err: null }, transaction: { message } } }));
    }).listen(0, '127.0.0.1');
    await once(solana, 'listening');
    try {
      const solanaRpcUrl = `http://127.0.0.1:${(solana.address() as AddressInfo).port}`;
      const g = gatewayWith(SETTLER, solanaRpcUrl);
      const other = await job({ description: `evalnet-spec:${SPEC} ${sellerTag(seller)}` });
      await g.checkJob({ ...request(j), deliveryTx: 'sig' });
      await refuses(request(j), 'delivery_tx is required', g);
      await refuses({ ...request(other), deliveryTx: 'sig' }, 'must carry one memo', g);
      await refuses({ ...request(plain), deliveryTx: 'sig' }, 'names no seller', g);
    } finally {
      solana.close();
    }
  });

  it('reports an unreachable RPC as an outage, not as a bad job', async () => {
    const offline = createBaseGateway({
      rpcUrl: 'http://127.0.0.1:1',
      commerce: lane.commerce.address,
      evaluator: lane.evaluator.address,
      settlerSk: SETTLER,
    });
    const j = await job();
    const error = await offline.checkJob(request(j)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(JobRefused);
  }, 20_000);
});
