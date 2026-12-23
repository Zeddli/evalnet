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
import type { Destination } from '../src/cctp.js';

/** Contracts that share a source file with another one. */
const FILES: Record<string, string> = { SellerAccount: 'SellerAccounts.sol', MockTokenMessenger: 'SellerAccounts.t.sol' };

function artifact(name: string): { abi: Abi; bytecode: Hex } {
  const url = new URL(`../../../adapters/base/out/${FILES[name] ?? `${name}.sol`}/${name}.json`, import.meta.url);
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

/** A second commerce contract, paid in Circle's USDC, and accounts for sellers on other chains. */
export async function deployUsdcLane(deployer: Actor, implementation: Address, usdc: Address, messenger: Address) {
  const init = encodeFunctionData({
    abi: artifact('AgenticCommerce').abi,
    functionName: 'initialize',
    args: [usdc, deployer.address],
  });
  const usdc_commerce = await deployer.deploy('CommerceProxy', [implementation, init]);
  const seller_accounts = await deployer.deploy('SellerAccounts', [usdc_commerce.address, messenger]);
  return { usdc_commerce, seller_accounts };
}

/** The seller's account on Base that pays out at `destination`; `operator` pays the gas. */
export async function sellerAccount(operator: Actor, factory: Address, destination: Destination) {
  const args = [operator.address, destination];
  const { transactionHash } = await operator.call('SellerAccounts', factory, 'create', args);
  return { address: await operator.read<Address>('SellerAccounts', factory, 'accountOf', args), tx: transactionHash };
}

/** Creates, funds and submits a job. The client commits to the brief in the description. */
export async function submitJob(o: {
  client: Actor;
  provider: Actor;
  /** The provider's seller account, when it is paid on another chain. */
  account?: Address;
  /** False when the client already holds the money (Circle's USDC cannot be minted). */
  mint?: boolean;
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
    o.account ?? provider.address,
    o.evaluator,
    o.expiredAt,
    o.description,
    zero,
  ]);
  const [event] = parseEventLogs({ abi: artifact(C).abi, eventName: 'JobCreated', logs: created.logs });
  const jobId = (event as unknown as { args: { jobId: bigint } }).args.jobId;
  o.onStep?.(`Job ${jobId} created on Base`, created.transactionHash);
  if (o.account === undefined) await provider.call(C, commerce, 'setBudget', [jobId, o.budget, '0x']);
  else await provider.call('SellerAccount', o.account, 'setBudget', [jobId, o.budget]);
  if (o.mint !== false) await client.call('TestUSDC', o.usdc, 'mint', [client.address, o.budget]);
  await client.call('TestUSDC', o.usdc, 'approve', [commerce, o.budget]);
  const funded = await client.call(C, commerce, 'fund', [jobId, '0x']);
  o.onStep?.('Buyer agent put the money in escrow', funded.transactionHash);
  await o.beforeSubmit?.(jobId);
  const submitted =
    o.account === undefined
      ? await provider.call(C, commerce, 'submit', [jobId, o.deliverableHash, '0x'])
      : await provider.call('SellerAccount', o.account, 'submit', [jobId, o.deliverableHash]);
  o.onStep?.('Seller agent delivered the work', submitted.transactionHash);
  return { jobId, submitTx: submitted.transactionHash };
}
