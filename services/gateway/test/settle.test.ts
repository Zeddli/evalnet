/** Retries of Base settlements; the chain itself is covered by test-base. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type BaseGateway, MAX_SETTLE_ATTEMPTS, settleJobs } from '../src/base.js';
import { type CaseRecord, JsonStore } from '../src/store.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-settle-'));
  new JsonStore(dir).putCase({
    case_id: '42',
    job_id: '7',
    settlement: { state: 'pending', attempts: 0, next_at: 0 },
  } as unknown as CaseRecord);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** One pass on a freshly loaded store, as after a restart. */
async function pass(now: number, settle: BaseGateway['settle']) {
  const store = new JsonStore(dir);
  await settleJobs({ store, base: { checkJob: async () => {}, settle }, log: () => {}, now: () => now });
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
