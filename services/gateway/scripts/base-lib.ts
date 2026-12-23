/** Deploys our ERC-8183 lane on Base and drives a job through it (scripts and tests). */
import { readFileSync } from 'node:fs';
import {
  type Abi,
  type Address,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  parseEventLogs,
  type TransactionReceipt,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const url = new URL(`../../../adapters/base/out/${name}.sol/${name}.json`, import.meta.url);
  const json = JSON.parse(readFileSync(url, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

/**
 * One account on one RPC. `confirmations` above 1 is for load-balanced public
 * RPCs, where the node that answers next may not have the last block yet.
 */
export function actor(rpcUrl: string, sk: string, confirmations = 1) {
  const account = privateKeyToAccount(sk as Hex);
  const transport = http(rpcUrl);
  const reader = createPublicClient({ chain: baseSepolia, transport, pollingInterval: 500 });
  const wallet = createWalletClient({ account, chain: baseSepolia, transport });

  const mined = async (hash: Hex): Promise<TransactionReceipt> => {
    const receipt = await reader.waitForTransactionReceipt({ hash, confirmations, timeout: 90_000 });
    if (receipt.status !== 'success') throw new Error(`transaction ${hash} reverted`);
    return receipt;
  };
  return {
    address: account.address,
    reader,
    async deploy(name: string, args: unknown[] = []) {
      const receipt = await mined(await wallet.deployContract({ ...artifact(name), args }));
      return { address: receipt.contractAddress!, tx_hash: receipt.transactionHash };
    },
    async call(name: string, address: Address, functionName: string, args: unknown[]) {
      const { abi } = artifact(name);
      return mined(await wallet.writeContract({ address, abi, functionName, args }));
    },
    async read<T>(name: string, address: Address, functionName: string, args: unknown[] = []) {
      return (await reader.readContract({ address, abi: artifact(name).abi, functionName, args })) as T;
    },
    async send(to: Address, value: bigint) {
      return mined(await wallet.sendTransaction({ to, value }));
    },
  };
}
export type Actor = ReturnType<typeof actor>;

/** `signer` is the relayer's secp256k1 address whose attestations settle jobs. */
export async function deployLane(deployer: Actor, signer: Address) {
  const usdc = await deployer.deploy('TestUSDC');
  const implementation = await deployer.deploy('AgenticCommerce');
  const init = encodeFunctionData({
    abi: artifact('AgenticCommerce').abi,
    functionName: 'initialize',
    args: [usdc.address, deployer.address],
  });
  const commerce = await deployer.deploy('CommerceProxy', [implementation.address, init]);
  const evaluator = await deployer.deploy('EvalNetEvaluator', [deployer.address, signer]);
  return { usdc, implementation, commerce, evaluator };
}

/** Creates, funds and submits a job. The client commits to the brief in the description. */
export async function submitJob(o: {
  client: Actor;
  provider: Actor;
  usdc: Address;
  commerce: Address;
  evaluator: Address;
  description: string;
  deliverableHash: string;
  budget: bigint;
  expiredAt: bigint;
  onStep?: (text: string, tx: Hex) => void;
  /** Runs when the job is funded, before the provider submits. */
  beforeSubmit?: (jobId: bigint) => Promise<void>;
}): Promise<{ jobId: bigint; submitTx: Hex }> {
  const { client, provider, commerce } = o;
  const C = 'AgenticCommerce';
  const zero = '0x0000000000000000000000000000000000000000';
  const created = await client.call(C, commerce, 'createJob', [
    provider.address,
    o.evaluator,
    o.expiredAt,
    o.description,
    zero,
  ]);
  const [event] = parseEventLogs({ abi: artifact(C).abi, eventName: 'JobCreated', logs: created.logs });
  const jobId = (event as unknown as { args: { jobId: bigint } }).args.jobId;
  o.onStep?.(`Job ${jobId} created on Base`, created.transactionHash);
  await provider.call(C, commerce, 'setBudget', [jobId, o.budget, '0x']);
  await client.call('TestUSDC', o.usdc, 'mint', [client.address, o.budget]);
  await client.call('TestUSDC', o.usdc, 'approve', [commerce, o.budget]);
  const funded = await client.call(C, commerce, 'fund', [jobId, '0x']);
  o.onStep?.('Buyer agent put the money in escrow', funded.transactionHash);
  await o.beforeSubmit?.(jobId);
  const submitted = await provider.call(C, commerce, 'submit', [jobId, o.deliverableHash, '0x']);
  o.onStep?.('Seller agent delivered the work', submitted.transactionHash);
  return { jobId, submitTx: submitted.transactionHash };
}
