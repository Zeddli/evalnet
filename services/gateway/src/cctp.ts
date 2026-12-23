/**
 * Paying sellers on another chain (IF-6): USDC leaves Base through Circle's
 * CCTP V2. A seller account burns it there for a fixed destination; Circle
 * attests the burn, and the USDC is minted on the seller's chain.
 */
import { address, getAddressEncoder, getProgramDerivedAddress } from '@solana/kit';
import { StrKey } from '@stellar/stellar-sdk';
import { concat, type Hex, pad, stringToHex, toHex } from 'viem';
import { z } from 'zod';
import type { BaseGateway } from './base.js';
import type { JsonStore, PayoutState } from './store.js';
import type { BeforeSend, SubmitResult, TransactionLookup } from './stellar.js';

export const IRIS = 'https://iris-api-sandbox.circle.com';
export const BASE_DOMAIN = 6;
/** Circle's TokenMessengerV2 on Base Sepolia. */
export const TOKEN_MESSENGER_BASE = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
/** Circle's CctpForwarder on Stellar testnet: mints, then passes the USDC on. */
export const CCTP_FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
const USDC_SOLANA = address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

export type PayoutChain = 'solana-devnet' | 'stellar-testnet';
export const PAYOUT_DOMAINS: Record<number, PayoutChain> = { 5: 'solana-devnet', 27: 'stellar-testnet' };

/** `Destination` of SellerAccounts.sol. */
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
    ...(m.forwardState === 'COMPLETE' && m.forwardTxHash ? { mintTx: m.forwardTxHash } : {}),
  };
}

export const MAX_PAYOUT_ATTEMPTS = 8;
const RETRY_BASE_MS = 10_000;
/** Circle falls back to a standard transfer, about 20 minutes, when its fast lane is full. */
const GIVE_UP_MS = 2 * 60 * 60_000;

export interface PayoutDeps {
  store: JsonStore;
  base: Pick<BaseGateway, 'forward' | 'forwarded'>;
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
      if (p.state === 'delivered') deps.log(`case ${rec.case_id}: seller paid on ${p.chain} (tx ${p.mint_tx})`);
    } catch (e) {
      const attempts = p.attempts + 1;
      const last = attempts >= MAX_PAYOUT_ATTEMPTS;
      save({ attempts, ...(last ? { state: 'failed' } : { next_at: now() + RETRY_BASE_MS * 2 ** attempts }) });
      const reason = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
      deps.log(
        `case ${rec.case_id}: payout attempt ${attempts}/${MAX_PAYOUT_ATTEMPTS} failed: ${reason.replace(/\s+/g, ' ')}`,
      );
    }
  }
}

async function advance(
  deps: PayoutDeps,
  p: PayoutState,
  save: (patch: Partial<PayoutState>) => void,
  now: number,
): Promise<void> {
  if (p.state === 'pending') {
    // A burn that was sent but not seen through is looked up, never repeated.
    if (p.burn_tx !== undefined && !(await deps.base.forwarded(p.burn_tx))) {
      save({ burn_tx: undefined });
    }
    const burn_tx = p.burn_tx ?? (await deps.base.forward(p.account, (tx) => save({ burn_tx: tx })));
    save({ state: 'burned', burn_tx, burned_at: now });
    return;
  }

  if (p.mint_tx !== undefined) {
    const sent = await deps.stellar.lookupTransaction(p.mint_tx);
    if (sent.status === 'SUCCESS') return save({ state: 'delivered' });
    if (sent.status === 'NOT_FOUND' && now / 1000 <= (p.mint_max_time ?? 0) + 30) return;
    save({ mint_tx: undefined, mint_max_time: undefined });
  }
  const burn = await (deps.readBurn ?? readBurn)(BASE_DOMAIN, p.burn_tx!);
  if (p.chain === 'solana-devnet') {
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
