/** Buyer and seller agents on Base, Stellar and Solana, for scripts/cross-chain.ts. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hexToBytes, specHashOf } from '@evalnet/evaluator';
import { address, getAddressDecoder, getAddressEncoder, getBase58Decoder } from '@solana/kit';
import {
  Address as StellarAddress,
  Contract,
  Horizon,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { type Address, bytesToHex, erc20Abi, formatUnits, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseDestination, type Destination, solanaDestination, stellarDestination } from '../src/cctp.js';
import { loadDeployments } from '../src/deployments.js';
import type { JobChain } from '../src/lanes.js';
import { deliveryMemo, sellerTag, SOLANA_RPC } from '../src/solana.js';
import { createJobInstruction, solanaSender, submitInstruction } from '../src/solana-escrow.js';
import { payoutScVal } from '../src/stellar-escrow.js';
import { feeIn6Decimals, USDC_BASE } from '../src/tiers.js';
import type { briefOf } from './agents-lib.js';
import { loadBaseEnv } from './base-env.js';
import { actor, sellerAccount, submitJob } from './base-lib.js';
import { solanaSeller } from './solana-lib.js';
import { stellarSeller } from './stellar-seller.js';

export type Place = 'base' | 'stellar' | 'solana';
export const PLACES: Record<Place, JobChain> = {
  base: 'base-sepolia',
  stellar: 'stellar-testnet',
  solana: 'solana-devnet',
};
/** What the escrow holds for the seller: 1 USDC. */
export const BUDGET = 1_000_000n;
const FEE = BigInt(feeIn6Decimals('low'));
const NEEDED = Number(formatUnits(BUDGET + FEE, 6));
const JOB_LIFETIME_S = 86_400;
const solanaRpc = process.env['SOLANA_RPC_URL'] || SOLANA_RPC;

/** An agent keeps its key in .run/, so it needs funding only once. */
export function agentSeed(name: string): Uint8Array {
  const file = new URL(`../../../.run/${name}.key`, import.meta.url);
  if (!existsSync(file)) {
    mkdirSync(new URL('.', file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return new Uint8Array(Buffer.from(readFileSync(file, 'utf8').trim(), 'hex'));
}

export interface SellerAgent {
  address: string;
  /** Its USDC, as a decimal number. */
  usdc(): Promise<string>;
  /** Where CCTP pays it, from another chain. */
  destination(): Promise<Destination>;
}

export async function sellerOn(place: Place): Promise<SellerAgent> {
  const seed = agentSeed(`${place}-seller`);
  if (place === 'solana') {
    const s = await solanaSeller(solanaRpc, seed);
    return { address: s.address, usdc: s.usdc, destination: () => solanaDestination(s.address) };
  }
  if (place === 'stellar') {
    const s = await stellarSeller(seed);
    return { address: s.address, usdc: s.usdc, destination: async () => stellarDestination(s.address) };
  }
  const { address: wallet } = privateKeyToAccount(bytesToHex(seed));
  return { address: wallet, usdc: () => usdcOnBase(wallet), destination: async () => baseDestination(wallet) };
}

const usdcOnBase = async (wallet: Address): Promise<string> =>
  formatUnits(
    await actor(loadBaseEnv().rpcUrl, generatePrivateKey()).reader.readContract({
      address: USDC_BASE,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [wallet],
    }),
    6,
  );

export interface Order {
  brief: ReturnType<typeof briefOf>;
  deliverableHash: string;
  seller: { place: Place; agent: SellerAgent };
  onStep: (chain: JobChain, text: string, tx?: string) => void;
}
export interface BuyerAgent {
  address: string;
  funds: string;
  missing: string[];
  /** For the x402 payment of EvalNet's fee. */
  walletSecret: string;
  maxPayment: bigint;
  usdc(): Promise<string>;
  /** Puts the budget in escrow and has the seller deliver; returns the job for EvalNet. */
  order(o: Order): Promise<object>;
}

export const buyerOn = (place: Place): Promise<BuyerAgent> =>
  ({ base: baseBuyer, stellar: stellarBuyer, solana: solanaBuyer })[place]();

async function baseBuyer(): Promise<BuyerAgent> {
  const env = loadBaseEnv();
  const { usdc_commerce: commerce, seller_accounts, evaluator } = loadDeployments().info.base as Record<string, Address>;
  if (!commerce || !seller_accounts || !evaluator) throw new Error('deploy the USDC lane first: base:deploy-cctp');
  const buyer = actor(env.rpcUrl, env.deployerSk, 2);
  const [eth, usdc] = await Promise.all([
    buyer.reader.getBalance({ address: buyer.address }),
    usdcOnBase(buyer.address),
  ]);
  const minEth = parseEther('0.0003');
  return {
    address: buyer.address,
    funds: `${formatUnits(eth, 18)} ETH, ${usdc} USDC`,
    missing: [
      ...(eth < minEth ? [`Buyer needs ${formatUnits(minEth, 18)} ETH on Base Sepolia for gas`] : []),
      ...(Number(usdc) < NEEDED ? [`Buyer needs ${NEEDED} USDC on Base Sepolia (https://faucet.circle.com)`] : []),
    ],
    walletSecret: env.deployerSk,
    maxPayment: FEE,
    usdc: () => usdcOnBase(buyer.address),
    async order({ brief, deliverableHash, seller, onStep }) {
      const step = (text: string, tx: string) => onStep('base-sepolia', text, tx);
      const local = seller.place === 'base';
      // Elsewhere, the seller's key here only takes and delivers the job: the money
      // goes to an account that can only send it to the seller's chain.
      const operator = actor(env.rpcUrl, local ? bytesToHex(agentSeed('base-seller')) : generatePrivateKey(), 2);
      await buyer.send(operator.address, parseEther('0.00005'));
      const account = local
        ? undefined
        : await sellerAccount(operator, seller_accounts, await seller.agent.destination());
      if (account) step('Seller agent opened an account that pays out on its own chain', account.tx);
      const signer = seller.place === 'solana' ? await solanaSeller(solanaRpc, agentSeed('solana-seller')) : undefined;
      let deliveryTx: string | undefined;
      const { jobId, submitTx } = await submitJob({
        client: buyer,
        provider: operator,
        account: account?.address,
        mint: false,
        usdc: USDC_BASE,
        commerce,
        evaluator,
        description: `${brief.title}. evalnet-spec:${specHashOf(brief)}${signer ? ` ${sellerTag(signer.address)}` : ''}`,
        deliverableHash,
        budget: BUDGET,
        expiredAt: BigInt(Math.floor(Date.now() / 1000) + JOB_LIFETIME_S),
        onStep: step,
        beforeSubmit: async (id) => {
          if (signer === undefined) return;
          deliveryTx = await signer.sign(deliveryMemo(commerce, id.toString(), deliverableHash));
          onStep('solana-devnet', 'Seller agent signed the delivery', deliveryTx);
        },
      });
      return {
        chain: 'base-sepolia',
        contract: commerce.toLowerCase(),
        job_id: jobId.toString(),
        submit_tx: submitTx,
        ...(deliveryTx === undefined ? {} : { delivery_tx: deliveryTx }),
      };
    },
  };
}

async function stellarBuyer(): Promise<BuyerAgent> {
  const secret =
    process.env['EVALNET_WALLET_SECRET'] ||
    execFileSync('stellar', ['keys', 'secret', 'evalnet-buyer'], { encoding: 'utf8' }).trim();
  const buyer = Keypair.fromSecret(secret);
  const escrow = loadDeployments().info.contracts['usdc-escrow'] as string | undefined;
  if (escrow === undefined) throw new Error('deploy the escrow first: scripts/deploy-usdc-escrow.sh');
  const server = new rpc.Server('https://soroban-testnet.stellar.org');
  const horizon = new Horizon.Server('https://horizon-testnet.stellar.org');
  const usdc = async (): Promise<string> => {
    const { balances } = await horizon.loadAccount(buyer.publicKey());
    return balances.find((b) => 'asset_code' in b && b.asset_code === 'USDC')?.balance ?? '0';
  };

  async function invoke(signer: Keypair, fn: string, ...args: xdr.ScVal[]) {
    const tx = await server.prepareTransaction(
      new TransactionBuilder(await server.getAccount(signer.publicKey()), {
        fee: '1000000',
        networkPassphrase: Networks.TESTNET,
      })
        .addOperation(new Contract(escrow!).call(fn, ...args))
        .setTimeout(60)
        .build(),
    );
    tx.sign(signer);
    const { hash } = await server.sendTransaction(tx);
    const done = await server.pollTransaction(hash, { attempts: 60 });
    if (done.status !== 'SUCCESS') throw new Error(`${fn}: ${done.status} ${hash}`);
    return { hash, value: done.returnValue && (scValToNative(done.returnValue) as unknown) };
  }

  const had = await usdc();
  return {
    address: buyer.publicKey(),
    funds: `${Number(had)} USDC`,
    missing: Number(had) < NEEDED ? [`Buyer needs ${NEEDED} USDC on Stellar testnet (https://faucet.circle.com)`] : [],
    walletSecret: secret,
    maxPayment: FEE * 10n,
    usdc,
    async order({ brief, deliverableHash, seller, onStep }) {
      const step = (text: string, tx: string) => onStep('stellar-testnet', text, tx);
      const local = seller.place === 'stellar';
      const operator = local ? Keypair.fromRawEd25519Seed(Buffer.from(agentSeed('stellar-seller'))) : Keypair.random();
      if (!local) await server.requestAirdrop(operator.publicKey());
      const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(hex)));
      const created = await invoke(
        buyer,
        'create_job',
        new StellarAddress(buyer.publicKey()).toScVal(),
        new StellarAddress(operator.publicKey()).toScVal(),
        payoutScVal(local ? { account: seller.agent.address } : await seller.agent.destination()),
        nativeToScVal(BUDGET * 10n, { type: 'i128' }),
        nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + JOB_LIFETIME_S), { type: 'u64' }),
        bytes(specHashOf(brief)),
        xdr.ScVal.scvU32(1),
      );
      const jobId = created.value as bigint;
      step(`Buyer agent created job ${jobId} and put the money in escrow`, created.hash);
      const id = nativeToScVal(jobId, { type: 'u64' });
      step('Seller agent delivered the work', (await invoke(operator, 'submit', id, bytes(deliverableHash))).hash);
      return { chain: 'stellar-testnet', contract: escrow, job_id: jobId.toString() };
    },
  };
}

async function solanaBuyer(): Promise<BuyerAgent> {
  const { info } = loadDeployments();
  const { solana, attestation_keys } = info as { solana?: { escrow: string }; attestation_keys: { ed25519_pk: string } };
  if (solana === undefined) throw new Error('deploy the escrow program first: adapters/solana');
  const program = address(solana.escrow);
  const seed = agentSeed('solana-buyer');
  const { rpc: node, signer, send } = await solanaSender(solanaRpc, seed);
  const usdc = (await solanaSeller(solanaRpc, seed)).usdc;
  const [{ value: lamports }, had] = await Promise.all([node.getBalance(signer.address).send(), usdc()]);
  const minLamports = 20_000_000n;
  // The usual secret key format: seed, then public key.
  const publicKey = getAddressEncoder().encode(signer.address);
  return {
    address: signer.address,
    funds: `${formatUnits(lamports, 9)} SOL, ${Number(had)} USDC`,
    missing: [
      ...(lamports < minLamports
        ? [`Buyer needs ${formatUnits(minLamports, 9)} SOL on Solana devnet (https://faucet.solana.com)`]
        : []),
      ...(Number(had) < NEEDED ? [`Buyer needs ${NEEDED} USDC on Solana devnet (https://faucet.circle.com)`] : []),
    ],
    walletSecret: getBase58Decoder().decode(new Uint8Array([...seed, ...publicKey])),
    maxPayment: FEE,
    usdc,
    async order({ brief, deliverableHash, seller, onStep }) {
      const step = (text: string, tx: string) => onStep('solana-devnet', text, tx);
      const local = seller.place === 'solana';
      const operator = await solanaSender(solanaRpc, local ? agentSeed('solana-seller') : randomBytes(32));
      const id = randomBytes(8).readBigUInt64LE();
      const lamportsForFees = new Uint8Array(12);
      new DataView(lamportsForFees.buffer).setUint32(0, 2, true);
      new DataView(lamportsForFees.buffer).setBigUint64(4, 2_000_000n, true);
      const fundOperator = {
        programAddress: address('11111111111111111111111111111111'),
        accounts: [
          { address: signer.address, role: 3, signer } as const,
          { address: operator.signer.address, role: 1 } as const,
        ],
        data: lamportsForFees,
      };
      const created = await send([
        ...(local ? [] : [fundOperator]),
        await createJobInstruction(program, signer, {
          id,
          provider: operator.signer.address,
          evaluator: getAddressDecoder().decode(hexToBytes(attestation_keys.ed25519_pk)),
          amount: BUDGET,
          expiresAt: BigInt(Math.floor(Date.now() / 1000) + JOB_LIFETIME_S),
          specHash: specHashOf(brief),
          tier: 1,
          payout: local ? { account: seller.agent.address } : await seller.agent.destination(),
        }),
      ]);
      step('Buyer agent created a job and put the money in escrow', created);
      const submitted = await operator.send([
        await submitInstruction(program, operator.signer, id, deliverableHash),
      ]);
      step('Seller agent delivered the work', submitted);
      return { chain: 'solana-devnet', contract: solana.escrow, job_id: id.toString() };
    },
  };
}
