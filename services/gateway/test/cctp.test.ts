/** Payouts to other chains: what is asked of CCTP, and recovery between its steps. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  advancePayouts,
  type Burn,
  MAX_PAYOUT_ATTEMPTS,
  type PayoutDeps,
  readBurn,
  solanaDestination,
  stellarDestination,
  usdcAccountOf,
} from '../src/cctp.js';
import type { JobLane } from '../src/lanes.js';
import { type CaseRecord, JsonStore, type PayoutState } from '../src/store.js';

const WALLET = '79CUEW45WYuZoDcb59266zXdc5scHaxUvxX1suRQaVYL';
const ACCOUNT = 'GCBLVGPIN443DEMEKE3BJLO67LR4EFL7Q5ZMV76RHQU625LKNZL6USRV';

describe('destinations', () => {
  it('pays a Solana wallet at its USDC token account, which Circle creates', async () => {
    expect(await usdcAccountOf(WALLET)).toBe('B6666TtddSM9oNWrrrV3WUoLH8HNU29q8gC7cZc1AH5e');
    const d = await solanaDestination(WALLET);
    expect(d.domain).toBe(5);
    // magic, version 0, 33 bytes: create the account of this wallet
    expect(d.hookData).toMatch(
      /^0x636374702d666f72776172640{24}000000000000002101[0-9a-f]{64}$/,
    );
    expect(d.mintRecipient).not.toBe(`0x${d.hookData.slice(-64)}`);
  });

  it('pays a Stellar account through the CctpForwarder', () => {
    const d = stellarDestination(ACCOUNT);
    expect(d).toMatchObject({ domain: 27, destinationCaller: d.mintRecipient });
    const hook = Buffer.from(d.hookData.slice(2), 'hex');
    expect(hook.subarray(0, 28).every((b) => b === 0)).toBe(true);
    expect(hook.readUInt32BE(28)).toBe(56);
    expect(hook.subarray(32).toString()).toBe(ACCOUNT);
    expect(() => stellarDestination('CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ')).toThrow('G…');
  });
});

describe('readBurn', () => {
  const answer = (body: unknown, status = 200) => ({
    fetchFn: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
  });
  it('tells unseen, waiting, attested and minted apart', async () => {
    expect(await readBurn(6, '0x1', answer({}, 404))).toBeUndefined();
    const waiting = { status: 'pending_confirmations', message: '0x', attestation: 'PENDING' };
    expect(await readBurn(6, '0x1', answer({ messages: [waiting] }))).toEqual({});
    const done = { status: 'complete', message: '0x01', attestation: '0x02' };
    expect(await readBurn(6, '0x1', answer({ messages: [done] }))).toEqual({
      attested: { message: '0x01', attestation: '0x02' },
    });
    const minted = { ...done, forwardState: 'COMPLETE', forwardTxHash: 'sig' };
    expect(await readBurn(6, '0x1', answer({ messages: [minted] }))).toMatchObject({ mintTx: 'sig' });
    const sending = { ...minted, forwardState: 'PENDING' };
    expect((await readBurn(6, '0x1', answer({ messages: [sending] })))?.mintTx).toBeUndefined();
    expect(await readBurn(27, '1', answer({ messages: [{ ...minted, forwardState: 'CONFIRMED' }] }))).toMatchObject({ mintTx: 'sig' });
    await expect(readBurn(6, '0x1', answer({}, 500))).rejects.toThrow('500');
  });
});

describe('advancePayouts', () => {
  let dir: string;
  let store: JsonStore;
  const payout = (): PayoutState => store.getCase('42')!.payout!;
  const start = (p: Partial<PayoutState>): void =>
    store.putCase({
      case_id: '42',
      payout: { state: 'pending', chain: 'stellar-testnet', account: '0xacc', attempts: 0, next_at: 0, ...p },
    } as CaseRecord);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-cctp-'));
    store = new JsonStore(dir);
  });
  afterEach(() => rmSync(dir, { recursive: true }));

  const attested: Burn = { attested: { message: '0x01', attestation: '0x02' } };
  const never = async (): Promise<never> => {
    throw new Error('must not be called');
  };
  const run = (now: number, o: { base?: Partial<JobLane>; stellar?: Partial<PayoutDeps['stellar']>; burn?: Burn }) =>
    advancePayouts({
      store,
      lanes: { 'base-sepolia': { forward: never, forwarded: never, ...o.base } },
      stellar: { mintAndForward: never, lookupTransaction: never, ...o.stellar },
      readBurn: async () => o.burn,
      log: () => {},
      now: () => now,
    });

  it('burns, waits for Circle, then mints on Stellar', async () => {
    start({});
    await run(1, { base: { forward: async () => '0xb' } });
    expect(payout()).toMatchObject({ state: 'burned', burn_tx: '0xb' });
    await run(2, {});
    expect(payout().state).toBe('burned');
    await run(3, {
      burn: attested,
      stellar: { mintAndForward: async () => ({ txHash: 'mint', ledger: 1 }) },
    });
    expect(payout()).toMatchObject({ state: 'delivered', mint_tx: 'mint' });
    await run(4, {});
  });

  it('leaves the mint on Solana to Circle', async () => {
    start({ state: 'burned', chain: 'solana-devnet', burn_tx: '0xb', burned_at: 0 });
    await run(1, { burn: attested });
    expect(payout().state).toBe('burned');
    await run(2, { burn: { ...attested, mintTx: 'sig' } });
    expect(payout()).toMatchObject({ state: 'delivered', mint_tx: 'sig' });
  });

  it('never burns twice when the answer to the first burn was lost', async () => {
    start({});
    const lost = async (_: string, onSent: (tx: string) => void): Promise<string> => {
      onSent('0xb');
      throw new Error('connection lost');
    };
    await run(0, { base: { forward: lost } });
    expect(payout()).toMatchObject({ state: 'pending', burn_tx: '0xb', attempts: 1 });
    await run(payout().next_at, { base: { forwarded: async () => true } });
    expect(payout()).toMatchObject({ state: 'burned', burn_tx: '0xb' });
  });

  it('recognises a mint that landed although its answer was lost', async () => {
    start({ state: 'burned', burn_tx: '0xb', burned_at: 0 });
    await run(0, {
      burn: attested,
      stellar: {
        mintAndForward: async (_m, _a, beforeSend) => {
          await beforeSend({ signed_tx_hash: 'mint', max_time: 60 });
          throw new Error('connection lost');
        },
      },
    });
    const { next_at } = payout();
    await run(next_at, { stellar: { lookupTransaction: async () => ({ status: 'NOT_FOUND' }) } });
    expect(payout()).toMatchObject({ state: 'burned', mint_tx: 'mint' });
    await run(next_at, {
      stellar: { lookupTransaction: async () => ({ status: 'SUCCESS', result: { txHash: 'mint', ledger: 1 } }) },
    });
    expect(payout()).toMatchObject({ state: 'delivered', mint_tx: 'mint' });
  });

  it('gives up after repeated failures, and says so', async () => {
    start({});
    for (let i = 0; i < MAX_PAYOUT_ATTEMPTS; i++) await run(payout().next_at, {});
    expect(payout()).toMatchObject({ state: 'failed', attempts: MAX_PAYOUT_ATTEMPTS });
  });
});
