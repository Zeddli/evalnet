/** Case history from events, the public routes, and the on-chain check. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import { publicKeys, signAttestation } from '@evalnet/attestation';
import { hexToBytes } from '@evalnet/evaluator';
import express from 'express';
import request from 'supertest';
import { expect, it } from 'vitest';
import { checkAttestation, explorerRouter, type VerifyDeps } from '../src/explorer.js';
import { loadDeployments, readLiveRun, RECORDED_CASES } from '../src/deployments.js';
import { applyEvent, type HistoryData, loadHistory, readEvents, saveHistory } from '../src/history.js';
import { TrialRunner } from '../src/trial.js';
import type { ChainCase } from '../src/verdicts.js';

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 9));
const member = Keypair.random().publicKey();
const u32 = (v: number) => nativeToScVal(v, { type: 'u32' });
const id = nativeToScVal(42n, { type: 'u64' });
const nullifier = xdr.ScVal.scvBytes(Buffer.alloc(32, 7));

function event(scope: string, name: string, ledger: number, ...values: xdr.ScVal[]) {
  return {
    topic: [xdr.ScVal.scvSymbol(scope), xdr.ScVal.scvSymbol(name)],
    value: xdr.ScVal.scvVec([id, ...values]),
    ledger,
    ledgerClosedAt: `2026-12-22T00:00:${String(ledger % 60).padStart(2, '0')}Z`,
    txHash: ledger.toString(16).padStart(64, '0'),
  };
}
const jobRef = nativeToScVal({ chain: 4, contract: 'https://gw.example', job_id: '<b>j</b>' });
const EVENTS = [
  event('case', 'opened', 101, jobRef, u32(1)),
  event('case', 'selected', 102, nativeToScVal([member]), xdr.ScVal.scvBytes(Buffer.alloc(32))),
  event('case', 'bonded', 103, nativeToScVal(member)),
  event('ballot', 'committed', 104, nullifier),
  event('ballot', 'revealed', 105, nullifier, u32(1)),
  event('case', 'verdict', 106, u32(1), u32(3), u32(0), u32(1)),
  event('case', 'claimed', 107, nullifier),
];

it('follows a case across pages and restarts without repeating events', async () => {
  const starts: number[] = [];
  const server = {
    getHealth: async () => ({ oldestLedger: 50 }),
    getEvents: async (r: { startLedger?: number; cursor?: string }) => {
      if (r.startLedger !== undefined) starts.push(r.startLedger);
      const last = r.cursor !== undefined;
      return {
        events: last ? EVENTS.slice(3) : EVENTS.slice(0, 4),
        cursor: `${BigInt(last ? 200 : 104) << 32n}-0`,
        latestLedger: 200,
      };
    },
  } as never;
  const dir = mkdtempSync(join(tmpdir(), 'evalnet-history-'));
  try {
    const file = join(dir, 'history.json');
    const first: HistoryData = { next: {}, cases: {} };
    await readEvents(first, server, CONTRACT);
    saveHistory(file, first);
    const data = loadHistory(file);
    await readEvents(data, server, CONTRACT);
    expect(starts).toEqual([51, 200]);
    const c = data.cases[`${CONTRACT}/42`]!;
    expect(c.events.map((e) => e.type)).toEqual([
      'opened', 'selected', 'bonded', 'committed', 'revealed', 'verdict', 'claimed',
    ]);
    expect(c).toMatchObject({ phase: 'Finalized', outcome: 1, approve: 3, reject: 0, abstain: 1, tier: 1 });
    expect(c.members).toEqual([member]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('serves cases and the dashboard under a strict content policy', async () => {
  const history: HistoryData = { next: {}, cases: {} };
  for (const e of EVENTS) applyEvent(history, CONTRACT, e);
  const app = express().use(explorerRouter({ history, info: {} }));
  expect((await request(app).get('/v1/cases')).body.cases[0]).toMatchObject({ case_id: '42', approve: 3 });
  expect((await request(app).get('/v1/cases/42')).body.events).toHaveLength(7);
  expect((await request(app).get('/v1/cases/43')).status).toBe(404);
  const page = await request(app).get('/');
  expect(page.status).toBe(200);
  expect(page.headers['content-security-policy']).toContain("script-src 'self'");
  expect(page.text).not.toMatch(/<script>|style=|onclick=/);
});

const signing = { ed25519Sk: '0x' + '11'.repeat(32), secp256k1Sk: '0x' + '22'.repeat(32) };
const hash = (b: string) => '0x' + b.repeat(32);
const att = signAttestation(
  {
    v: 1,
    case_id: '42',
    job_ref: { chain: 'web2', contract: 'https://gw.example', job_id: 'j' },
    spec_hash: hash('aa'),
    deliverable_hash: hash('bb'),
    tier: 'low',
    outcome: 'PASS',
    counts: { approve: 3, reject: 0, abstain: 1 },
    stellar: { network: 'testnet', contract: CONTRACT, ledger: 106, tx_hash: '1'.repeat(64) },
    issued_at: 1,
  },
  signing,
);
const chainCase: ChainCase = {
  case_id: 42n,
  job_ref: { chain: 4, contract: 'https://gw.example', job_id: 'j' },
  spec_hash: hexToBytes(hash('aa')),
  deliverable_hash: hexToBytes(hash('bb')),
  tier: 1,
  phase: 5,
  approve: 3,
  reject: 0,
  outcome: 1,
};
const deps = (over: Partial<VerifyDeps> = {}): VerifyDeps => ({
  keys: publicKeys(signing),
  caseManagers: [CONTRACT],
  readCase: async () => chainCase,
  ...over,
});

it('accepts an attestation only if the contract agrees with it', async () => {
  expect(await checkAttestation(att, deps())).toEqual({ valid: true, reasons: [], onchain: 'match' });

  // Properly signed, but not what the contract says.
  const other = deps({ readCase: async () => ({ ...chainCase, outcome: 2, approve: 0, reject: 3 }) });
  const lie = await checkAttestation(att, other);
  expect(lie).toMatchObject({ valid: false, onchain: 'mismatch' });
  expect(lie.reasons).toContain('onchain: outcome differs');

  // A look-alike contract never counts, whatever it answers.
  expect((await checkAttestation(att, deps({ caseManagers: [] }))).valid).toBe(false);

  // Signatures still stand when the chain cannot be read, and it says so.
  const offline = deps({ readCase: async () => Promise.reject(new Error('rpc down')) });
  expect(await checkAttestation(att, offline)).toMatchObject({ valid: true, onchain: 'unavailable' });
});

it('reads no chain for a badly signed attestation', async () => {
  let reads = 0;
  const counted = deps({
    readCase: async () => {
      reads++;
      return chainCase;
    },
  });
  expect((await checkAttestation({ ...att, issued_at: 2 }, counted)).valid).toBe(false);
  expect(reads).toBe(0);
});

it('every recorded attestation verifies with the published keys', async () => {
  const { keys, caseManagers } = loadDeployments();
  const recorded = Object.values(loadHistory(RECORDED_CASES).cases).filter((c) => c.attestation);
  expect(recorded.length).toBeGreaterThan(0);
  for (const c of recorded) {
    expect(await checkAttestation(c.attestation, { keys, caseManagers })).toMatchObject({ valid: true });
    expect(c.attestation!.counts).toEqual({ approve: c.approve, reject: c.reject, abstain: c.abstain });
  }
});

it('serves the recorded cross-chain run, whose cases are all recorded', async () => {
  const app = express().use(explorerRouter({ history: loadHistory(RECORDED_CASES), info: {} }));
  const res = await request(app).get('/v1/live').expect(200);
  expect(res.body).toEqual(readLiveRun());
  expect(readLiveRun('/nonexistent.json')).toBeUndefined();
  const lanes = res.body.lanes as { id: string; case_id: string; steps: { url?: string }[] }[];
  expect(lanes.map((l) => l.id)).toEqual(['base', 'stellar', 'web2']);
  for (const l of lanes) await request(app).get(`/v1/cases/${l.case_id}`).expect(200);
});

it('runs one sample job at a time and frees the slot when it ends', async () => {
  let finish = (): void => {};
  const logged: string[] = [];
  const runner = new TrialRunner(
    () => new Promise((_, reject) => (finish = () => reject(new Error('no verdict')))),
    (m) => logged.push(m),
  );
  const first = runner.start('good')!;
  expect(runner.start('bad')).toBeUndefined();
  finish();
  await expect.poll(() => runner.get(first.id)?.status).toBe('failed');
  expect(logged).toEqual(['sample job failed: no verdict']);
  expect(runner.start('bad')).toBeDefined();
});
