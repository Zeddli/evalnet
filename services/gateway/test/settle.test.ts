/** Retries of Base settlements; the chain itself is covered by test-base. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type JobLane, MAX_SETTLE_ATTEMPTS, settleJobs } from '../src/lanes.js';
import { type CaseRecord, JsonStore } from '../src/store.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-settle-'));
  new JsonStore(dir).putCase({
    case_id: '42',
    job_id: '7',
    attestation: { job_ref: { chain: 'base-sepolia' } },
    settlement: { state: 'pending', attempts: 0, next_at: 0 },
  } as unknown as CaseRecord);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One pass on a freshly loaded store, as after a restart. */
async function pass(now: number, settle: JobLane['settle'], payoutOf: JobLane['payoutOf'] = async () => undefined) {
  const store = new JsonStore(dir);
  await settleJobs({ store, lanes: { 'base-sepolia': { checkJob: async () => {}, settle, payoutOf, forward: async () => '0x', forwarded: async () => true } }, log: () => {}, now: () => now });
  return store.getCase('42')!.settlement!;
}

it('settles once and keeps the transaction', async () => {
  let calls = 0;
  const settle = async () => `0x${++calls}`;
  expect(await pass(1, settle)).toMatchObject({ state: 'settled', tx_hash: '0x1' });
  await pass(2, settle);
  expect(calls).toBe(1);
});

it('accepts a job that was already settled', async () => {
  const done = await pass(1, async () => null);
  expect(done.state).toBe('settled');
  expect(done.tx_hash).toBeUndefined();
});

it('backs off across restarts and gives up after the last attempt', async () => {
  let calls = 0;
  const settle = async () => {
    calls++;
    throw new Error('rpc down');
  };
  let s = await pass(0, settle);
  expect(s).toMatchObject({ state: 'pending', attempts: 1 });
  await pass(s.next_at - 1, settle);
  expect(calls).toBe(1);
  while (s.state === 'pending') s = await pass(s.next_at, settle);
  expect(s.state).toBe('failed');
  expect(calls).toBe(MAX_SETTLE_ATTEMPTS);
});

it('starts the payout to another chain only once the job is settled', async () => {
  const to = async () => ({ account: '0xacc', chain: 'solana-devnet' as const });
  const payout = () => new JsonStore(dir).getCase('42')!.payout;
  const down = async () => {
    throw new Error('down');
  };
  const { next_at } = await pass(0, down, to);
  expect(payout()).toBeUndefined();
  await pass(next_at, async () => '0x1', to);
  expect(payout()).toMatchObject({ state: 'pending', account: '0xacc', chain: 'solana-devnet' });
});
