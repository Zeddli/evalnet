/**
 * Paying sellers on another chain (IF-6), through Circle's CCTP V2. The escrow
 * side burns USDC for a destination fixed in advance; Circle attests the burn,
 * and the USDC is minted on the seller's chain.
 */
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { StrKey } from '@stellar/stellar-sdk';
import { concat, type Hex, isAddress, pad, stringToHex, toHex } from 'viem';
import { z } from 'zod';
import { CHAIN_NAMES, type JobChain, type JobLanes, reasonOf } from './lanes.js';
import type { JsonStore, PayoutState } from './store.js';
import type { BeforeSend, SubmitResult, TransactionLookup } from './stellar.js';

export const IRIS = 'https://iris-api-sandbox.circle.com';
/** Circle's TokenMessengerV2 on Base Sepolia. */
export const TOKEN_MESSENGER_BASE = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
/** Circle's CctpForwarder on Stellar testnet: mints, then passes the USDC on. */
export const CCTP_FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
/** Circle's USDC on Solana devnet. */
export const USDC_SOLANA = address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

const DOMAINS: Record<JobChain, number> = { 'solana-devnet': 5, 'base-sepolia': 6, 'stellar-testnet': 27 };
export const PAYOUT_DOMAINS: Partial<Record<number, JobChain>> = Object.fromEntries(
  Object.entries(DOMAINS).map(([chain, domain]) => [domain, chain as JobChain]),
);

/** Where CCTP pays; the fee limit counts 6 decimals. */
export interface Destination {
  domain: number;
  mintRecipient: Hex;
  destinationCaller: Hex;
  maxFee: bigint;
  hookData: Hex;
}

/** The USDC token account of a Solana wallet, which CCTP mints into. */
export async function usdcAccountOf(wallet: string): Promise<string> {
  const encode = getAddressEncoder().encode;
  const [ata] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM,
    seeds: [encode(address(wallet)), encode(TOKEN_PROGRAM), encode(USDC_SOLANA)],
  });
  return ata;
}

const solanaBytes = (a: string): Hex => toHex(new Uint8Array(getAddressEncoder().encode(address(a))));

/** Circle mints on Solana, and first creates the wallet's USDC account when it has none. */
export async function solanaDestination(wallet: string): Promise<Destination> {
  return {
    domain: 5,
    mintRecipient: solanaBytes(await usdcAccountOf(wallet)),
    destinationCaller: pad('0x', { size: 32 }),
    maxFee: 150_000n,
    hookData: concat([
      stringToHex('cctp-forward', { size: 24 }),
      toHex(0, { size: 4 }),
      toHex(33, { size: 4 }),
      toHex(1, { size: 1 }),
      solanaBytes(wallet),
    ]),
  };
}

/** Circle mints on Base. */
export function baseDestination(account: string): Destination {
  if (!isAddress(account)) throw new Error('0x address expected');
  return {
    domain: 6,
    mintRecipient: pad(account, { size: 32 }),
    destinationCaller: pad('0x', { size: 32 }),
    maxFee: 100_000n,
    // Version 0, and no further instructions.
    hookData: stringToHex('cctp-forward', { size: 32 }),
  };
}

/** The account needs a USDC trustline. Anyone may submit the mint; the gateway does. */
export function stellarDestination(account: string): Destination {
  if (!StrKey.isValidEd25519PublicKey(account)) throw new Error('G… address expected');
  const forwarder = toHex(new Uint8Array(StrKey.decodeContract(CCTP_FORWARDER)));
  return {
    domain: 27,
    mintRecipient: forwarder,
    destinationCaller: forwarder,
    maxFee: 1_000n,
    hookData: concat([
      pad('0x', { size: 24 }),
      toHex(0, { size: 4 }),
      toHex(account.length, { size: 4 }),
      stringToHex(account),
    ]),
  };
}

const hex = z.string().regex(/^0x[0-9a-fA-F]*$/);
const messagesSchema = z.object({
  messages: z
    .array(
      z.object({
        status: z.string(),
        message: hex.nullish(),
        // "PENDING" until Circle has signed.
        attestation: z.string().nullish(),
        forwardState: z.string().nullish(),
        forwardTxHash: z.string().nullish(),
      }),
    )
    .min(1),
});

export interface Burn {
  /** Set once Circle has attested the burn. */
  attested?: { message: Hex; attestation: Hex };
  /** Set once Circle has minted it, on chains where Circle does that. */
  mintTx?: string;
}

/** What Circle knows about a burn; undefined while it has not seen it. */
export async function readBurn(
  domain: number,
  tx: string,
  o: { url?: string; fetchFn?: typeof fetch } = {},
): Promise<Burn | undefined> {
  const res = await (o.fetchFn ?? fetch)(`${o.url ?? IRIS}/v2/messages/${domain}?transactionHash=${tx}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Circle's attestation service answered ${res.status}`);
  const m = messagesSchema.parse(await res.json()).messages[0]!;
  if (m.forwardState === 'FAILED') throw new Error('Circle could not mint the payout');
  const attestation = hex.safeParse(m.attestation);
  return {
    ...(m.status === 'complete' && m.message && attestation.success
      ? { attested: { message: m.message as Hex, attestation: attestation.data as Hex } }
      : {}),
    // CONFIRMED: minted, while COMPLETE waits for finality, which takes long on Base.
    ...(/^(CONFIRMED|COMPLETE)$/.test(m.forwardState ?? '') && m.forwardTxHash ? { mintTx: m.forwardTxHash } : {}),
  };
}

export const MAX_PAYOUT_ATTEMPTS = 8;
const RETRY_BASE_MS = 10_000;
/** Circle falls back to a standard transfer, about 20 minutes, when its fast lane is full. */
const GIVE_UP_MS = 2 * 60 * 60_000;

export interface PayoutDeps {
  store: JsonStore;
  lanes: { [C in JobChain]?: Pick<NonNullable<JobLanes[C]>, 'forward' | 'forwarded'> };
  stellar: {
    mintAndForward(message: Hex, attestation: Hex, beforeSend: BeforeSend): Promise<SubmitResult>;
    lookupTransaction(hash: string): Promise<TransactionLookup>;
  };
  readBurn?: typeof readBurn;
  log: (msg: string) => void;
  now?: () => number;
}

/** Moves every due payout one step on. Each transaction is stored before anything can be lost. */
export async function advancePayouts(deps: PayoutDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  for (const rec of deps.store.listDuePayouts(now())) {
    let p = rec.payout!;
    const save = (patch: Partial<PayoutState>): void => {
      p = { ...p, ...patch };
      deps.store.patchCase(rec.case_id, { payout: p });
    };
    try {
      await advance(deps, p, save, now());
      if (p.state === 'delivered') deps.log(`case ${rec.case_id}: seller paid on ${CHAIN_NAMES[p.chain]} (tx ${p.mint_tx})`);
    } catch (e) {
      const attempts = p.attempts + 1;
      const last = attempts >= MAX_PAYOUT_ATTEMPTS;
      save({ attempts, ...(last ? { state: 'failed' } : { next_at: now() + RETRY_BASE_MS * 2 ** attempts }) });
      deps.log(`case ${rec.case_id}: payout attempt ${attempts}/${MAX_PAYOUT_ATTEMPTS} failed: ${reasonOf(e)}`);
    }
  }
}

async function advance(
  deps: PayoutDeps,
  p: PayoutState,
  save: (patch: Partial<PayoutState>) => void,
  now: number,
): Promise<void> {
  // Payouts stored before there were other lanes came from Base.
  const from = p.from ?? 'base-sepolia';
  if (p.state === 'pending') {
    const lane = deps.lanes[from];
    if (lane === undefined) throw new Error(`${CHAIN_NAMES[from]} is not configured`);
    // A burn that was sent but not seen through is looked up, never repeated.
    if (p.burn_tx !== undefined && !(await lane.forwarded(p.burn_tx, p.account))) {
      save({ burn_tx: undefined });
    }
    const burn_tx = p.burn_tx ?? (await lane.forward(p.account, (tx) => save({ burn_tx: tx })));
    save({ state: 'burned', burn_tx, burned_at: now });
    return;
  }

  if (p.mint_tx !== undefined) {
    const sent = await deps.stellar.lookupTransaction(p.mint_tx);
    if (sent.status === 'SUCCESS') return save({ state: 'delivered' });
    if (sent.status === 'NOT_FOUND' && now / 1000 <= (p.mint_max_time ?? 0) + 30) return;
    save({ mint_tx: undefined, mint_max_time: undefined });
  }
  const burn = await (deps.readBurn ?? readBurn)(DOMAINS[from], p.burn_tx!);
  // Circle mints on Base and Solana, but not on Stellar.
  if (p.chain !== 'stellar-testnet') {
    if (burn?.mintTx !== undefined) return save({ state: 'delivered', mint_tx: burn.mintTx });
  } else if (burn?.attested !== undefined) {
    const { message, attestation } = burn.attested;
    const { txHash } = await deps.stellar.mintAndForward(message, attestation, (s) =>
      save({ mint_tx: s.signed_tx_hash, mint_max_time: s.max_time }),
    );
    return save({ state: 'delivered', mint_tx: txHash });
  }
  if (now - (p.burned_at ?? now) > GIVE_UP_MS) {
    save({ state: 'failed' });
    deps.log(`payout of burn ${p.burn_tx} was not delivered in time`);
  }
}
