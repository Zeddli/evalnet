import { afterEach, describe, expect, it } from 'vitest';
import {
  Account,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attemptPendingOpen,
  processEvaluation,
  type GatewayDeps,
} from '../src/app.js';
import { RevealScheduler } from '../src/revealer.js';
import { StellarSubmitter } from '../src/stellar.js';
import { JsonStore } from '../src/store.js';

const PASSPHRASE = Networks.TESTNET;
const REQUEST_ID = 'recovery-job';

function success(caseId = 7): rpc.Api.GetTransactionResponse {
  return {
    status: rpc.Api.GetTransactionStatus.SUCCESS,
    ledger: 501,
    returnValue: xdr.ScVal.scvU64(BigInt(caseId)),
  } as rpc.Api.GetTransactionResponse;
}

function missing(): rpc.Api.GetTransactionResponse {
  return { status: rpc.Api.GetTransactionStatus.NOT_FOUND } as rpc.Api.GetTransactionResponse;
}

function failed(): rpc.Api.GetTransactionResponse {
  return { status: rpc.Api.GetTransactionStatus.FAILED } as rpc.Api.GetTransactionResponse;
}

class FakeRpc {
  readonly sent: Transaction[] = [];
  readonly lookups: string[] = [];
  latestLedger = 500;
  sendImpl: (tx: Transaction) => Promise<rpc.Api.SendTransactionResponse>;
  lookupImpl: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
  private accountCalls = 0;

  constructor(private readonly address: string) {
    this.sendImpl = async (tx) => this.pending(tx);
    this.lookupImpl = async () => success();
  }

  async getAccount(): Promise<Account> {
    // A failed transaction consumes its source sequence, so rebuilt txs must
    // not accidentally reuse the same envelope in these tests.
    this.accountCalls += 1;
    return new Account(this.address, String(100 + this.accountCalls));
  }

  async prepareTransaction(tx: Transaction): Promise<Transaction> {
    return tx;
  }

  async sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse> {
    this.sent.push(tx);
    return this.sendImpl(tx);
  }

  async getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse> {
    this.lookups.push(hash);
    return this.lookupImpl(hash);
  }

  async getLatestLedger(): Promise<{ sequence: number }> {
    return { sequence: this.latestLedger };
  }

  private pending(tx: Transaction): rpc.Api.SendTransactionResponse {
    return {
      status: 'PENDING',
      hash: Buffer.from(tx.hash()).toString('hex'),
    } as rpc.Api.SendTransactionResponse;
  }
}

interface Harness {
  dir: string;
  store: JsonStore;
  deps: GatewayDeps;
  fakeRpc: FakeRpc;
}

const dirs: string[] = [];

function createHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'evalnet-gw-recovery-'));
  dirs.push(dir);
  const keypair = Keypair.random();
  const fakeRpc = new FakeRpc(keypair.publicKey());
  const submitter = new StellarSubmitter({
    rpcUrl: 'http://unused.test',
    passphrase: PASSPHRASE,
    caseManagerId: StrKey.encodeContract(Buffer.alloc(32, 1)),
    secret: keypair.secret(),
    server: fakeRpc as unknown as rpc.Server,
  });
  const store = new JsonStore(dir);
  const scheduler = new RevealScheduler(submitter, store, { backoffLedgers: 0 });
  const deps: GatewayDeps = {
    config: {
      STELLAR_RPC_URL: 'http://unused.test',
      STELLAR_NETWORK_PASSPHRASE: PASSPHRASE,
      CASE_MANAGER_ID: StrKey.encodeContract(Buffer.alloc(32, 1)),
      GATEWAY_SECRET: keypair.secret(),
      PAY_TO: keypair.publicKey(),
      X402_FACILITATOR_URL: 'http://unused.test',
      BASE_X402_FACILITATOR_URL: 'http://base-facilitator.invalid',
      SOLANA_RPC_URL: 'http://solana.invalid',
      OZ_RELAYER_API_KEY: 'unused',
      PINATA_JWT: 'unused',
      RELAYER_ED25519_SK: '0x' + '11'.repeat(32),
      RELAYER_SECP256K1_SK: '0x' + '22'.repeat(32),
      PUBLIC_ORIGIN: 'https://gw.example',
      BASE_RPC_URL: 'http://127.0.0.1:1',
      IPFS_GATEWAY_URL: 'unused.test',
      DATA_DIR: dir,
      PORT: 8081,
    },
    store,
    submitter,
    scheduler,
    pinFileFn: async () => 'bafy-content',
    pinJsonFn: async () => 'bafy-envelope',
    pendingRetryDelayMs: 60_000,
  };
  return { dir, store, deps, fakeRpc };
}

async function loseOpenResponse(h: Harness, onFirstSend?: () => void): Promise<void> {
  h.fakeRpc.sendImpl = async (tx) => {
    if (h.fakeRpc.sent.length === 1) {
      onFirstSend?.();
      throw new Error('response lost after send');
    }
    return {
      status: 'PENDING',
      hash: Buffer.from(tx.hash()).toString('hex'),
    } as rpc.Api.SendTransactionResponse;
  };
  const outcome = await processEvaluation(h.deps, 'https://gw.example', {
    brief: {
      v: 1,
      title: 'recovery test',
      criteria: [{ id: 'c1', text: 'Valid JSON', must: true, check: 'llm' }],
      format: { mime: ['application/json'], max_bytes: 1024 },
      deadline: 1766400000,
    },
    deliverable: {
      mime: 'application/json',
      bytes_b64: Buffer.from('{"ok":true}').toString('base64'),
    },
    tier: 'medium',
    job_ref: { contract: 'https://jobs.example', job_id: REQUEST_ID },
  });
  expect(outcome.body.status).toBe('pending_open');
  expect(h.store.getPendingOpen(REQUEST_ID)).toMatchObject({
    status: 'submitted',
    signed_tx_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    max_time: expect.any(Number),
  });
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('open_case durable submission recovery', () => {
  it('persists hash and TimeBounds before send, then recovers SUCCESS without resubmitting', async () => {
    const h = createHarness();
    let persistedAtSend: unknown;
    await loseOpenResponse(h, () => {
      persistedAtSend = new JsonStore(h.dir).getPendingOpen(REQUEST_ID);
    });

    const rec = h.store.getPendingOpen(REQUEST_ID)!;
    expect(persistedAtSend).toMatchObject({
      request_id: REQUEST_ID,
      status: 'submitted',
      signed_tx_hash: rec.signed_tx_hash,
      max_time: rec.max_time,
    });
    expect(Number(h.fakeRpc.sent[0]!.timeBounds?.maxTime)).toBe(rec.max_time);
    expect(rec.max_time!).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 59);

    // Reopen the JSON store to exercise the restart path, not just an
    // in-memory retry.
    const reopenedStore = new JsonStore(h.dir);
    const retryDeps = {
      ...h.deps,
      store: reopenedStore,
      scheduler: new RevealScheduler(h.deps.submitter, reopenedStore, { backoffLedgers: 0 }),
    };
    const ok = await attemptPendingOpen(retryDeps, reopenedStore.getPendingOpen(REQUEST_ID)!);

    expect(ok).toBe(true);
    expect(h.fakeRpc.sent).toHaveLength(1);
    expect(h.fakeRpc.lookups).toEqual([rec.signed_tx_hash]);
    expect(reopenedStore.getPendingOpen(REQUEST_ID)).toMatchObject({
      status: 'opened',
      case_id: '7',
      tx_hash: rec.signed_tx_hash,
    });
  });

  it('waits on NOT_FOUND before maxTime plus ledger-close slack', async () => {
    const h = createHarness();
    await loseOpenResponse(h);
    const before = h.store.getPendingOpen(REQUEST_ID)!;
    h.fakeRpc.lookupImpl = async () => missing();

    const ok = await attemptPendingOpen(h.deps, before);

    expect(ok).toBe(false);
    expect(h.fakeRpc.sent).toHaveLength(1);
    expect(h.store.getPendingOpen(REQUEST_ID)).toMatchObject({
      status: 'submitted',
      signed_tx_hash: before.signed_tx_hash,
      max_time: before.max_time,
      last_error: expect.stringContaining('awaiting inclusion'),
    });
  });

  it('rebuilds exactly once on NOT_FOUND after expiry', async () => {
    const h = createHarness();
    await loseOpenResponse(h);
    const before = h.store.getPendingOpen(REQUEST_ID)!;
    before.max_time = Math.floor(Date.now() / 1000) - 31;
    const oldHash = before.signed_tx_hash;
    h.store.putPendingOpen(before);
    let lookups = 0;
    h.fakeRpc.lookupImpl = async () => {
      lookups += 1;
      return lookups === 1 ? missing() : success();
    };

    const ok = await attemptPendingOpen(h.deps, before);

    expect(ok).toBe(true);
    expect(h.fakeRpc.sent).toHaveLength(2);
    const after = h.store.getPendingOpen(REQUEST_ID)!;
    expect(after.status).toBe('opened');
    expect(after.signed_tx_hash).not.toBe(oldHash);
    expect(after.tx_hash).toBe(after.signed_tx_hash);
  });

  it('rebuilds exactly once after a confirmed FAILED result', async () => {
    const h = createHarness();
    await loseOpenResponse(h);
    const before = h.store.getPendingOpen(REQUEST_ID)!;
    const oldHash = before.signed_tx_hash;
    let lookups = 0;
    h.fakeRpc.lookupImpl = async () => {
      lookups += 1;
      return lookups === 1 ? failed() : success();
    };

    const ok = await attemptPendingOpen(h.deps, before);

    expect(ok).toBe(true);
    expect(h.fakeRpc.sent).toHaveLength(2);
    expect(h.store.getPendingOpen(REQUEST_ID)).toMatchObject({
      status: 'opened',
      case_id: '7',
    });
    expect(h.store.getPendingOpen(REQUEST_ID)!.signed_tx_hash).not.toBe(oldHash);
  });
});

describe('reveal_seed durable submission recovery', () => {
  it('checks a submitted reveal by hash instead of revealing twice', async () => {
    const h = createHarness();
    h.fakeRpc.sendImpl = async () => {
      throw new Error('response lost after successful reveal send');
    };
    const scheduler = h.deps.scheduler;
    scheduler.schedule({
      case_id: '9',
      gateway_salt_hex: '11'.repeat(32),
      not_before_ledger: 0,
    });

    await scheduler.tick();
    const submitted = h.store.getReveal('9')!;
    expect(submitted).toMatchObject({
      status: 'pending',
      pending_gateway: true,
      gateway_submission: {
        signed_tx_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        max_time: expect.any(Number),
      },
    });

    const submittedHash = submitted.gateway_submission!.signed_tx_hash;
    await scheduler.tick();

    expect(h.fakeRpc.sent).toHaveLength(1);
    expect(h.fakeRpc.lookups).toEqual([submittedHash]);
    expect(h.store.getReveal('9')).toMatchObject({
      status: 'done',
      pending_gateway: false,
    });
    expect(h.store.getReveal('9')!.gateway_submission).toBeUndefined();
  });
});

it('sends one transaction at a time, so two cases never share a sequence number', async () => {
  const keypair = Keypair.random();
  const fake = new FakeRpc(keypair.publicKey());
  let confirmed = 100;
  // Like the network: the account only moves on once a transaction is confirmed.
  fake.getAccount = async () => new Account(keypair.publicKey(), String(confirmed));
  fake.lookupImpl = async () => {
    confirmed += 1;
    return success();
  };
  const submitter = new StellarSubmitter({
    rpcUrl: 'https://rpc.invalid',
    passphrase: PASSPHRASE,
    caseManagerId: StrKey.encodeContract(Buffer.alloc(32, 1)),
    secret: keypair.secret(),
    server: fake as unknown as rpc.Server,
  });
  const reveal = (caseId: string, beforeSend?: () => void) =>
    submitter.revealSeed(caseId, 2, new Uint8Array(32), beforeSend);
  const refused = reveal('1', () => {
    throw new Error('store is full');
  });
  await Promise.all([expect(refused).rejects.toThrow('store is full'), reveal('2'), reveal('3')]);
  expect(fake.sent.map((tx) => tx.sequence)).toEqual(['101', '102']);
});
