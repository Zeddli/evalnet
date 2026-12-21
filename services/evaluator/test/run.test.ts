/**
 * processCase (run.ts) end-to-end offline: fake RPC + fake fetch + a
 * scripted model adapter, covering the bond → fetch → judge → store-vote
 * flow, the hash-mismatch shortcut, and restart idempotency.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { buildRuntimeTest, pendingCases, processCase, type NodeRuntime } from '../src/node/run.js';
import { Keystore } from '../src/node/keystore.js';
import { sealEnvelope } from '../src/envelope.js';
import { testBrief } from './envelope.test.js';
import type { ModelAdapter } from '../src/adapters/types.js';

const CONTRACT = 'CBSQFD7IJH34F3YMHAXDUILYNGCGGPB6VHU4T2IWJ7F3BZU5NQQHSOMY';
const kp = Keypair.random();
const OPERATOR = kp.publicKey();

const CONTENT = {
  brief: testBrief,
  deliverable: { mime: 'application/json', bytes_b64: Buffer.from('{"a":1}').toString('base64') },
};

const scriptedAdapter = (): ModelAdapter => ({
  family: 'test',
  id: 'test-model',
  complete: async () => JSON.stringify({ pass: true, evidence: 'looks fine' }),
});

/** Fake rpc.Server surface for submitContractCall (bond) + getCase (read). */
function fakeServer(opts: { caseView?: Record<string, unknown>; failBond?: boolean } = {}) {
  return {
    async getAccount(address: string) {
      return new Account(address, '100');
    },
    async prepareTransaction(tx: { sign: (k: unknown) => void }) {
      return tx;
    },
    async sendTransaction() {
      return { status: 'PENDING', hash: 'fake-tx-hash' };
    },
    async getTransaction() {
      if (opts.failBond) return { status: 'FAILED', resultXdr: 'fake' };
      return { status: 'SUCCESS' };
    },
    async simulateTransaction() {
      return { result: { retval: nativeToScVal(opts.caseView ?? {}) } };
    },
  };
}

/** A minimal IF-2 CaseView the way scValToNative would decode it. */
function caseView(specHash: string, delivHash: string): Record<string, unknown> {
  return {
    case_id: 1n,
    spec_hash: Buffer.from(specHash.slice(2), 'hex'),
    deliverable_hash: Buffer.from(delivHash.slice(2), 'hex'),
    members: [OPERATOR],
  };
}

function fakeGet(routes: Record<string, { body?: unknown; bytes?: Uint8Array }>) {
  return async (url: string): Promise<Response> => {
    const route = Object.keys(routes).find((r) => url.includes(r));
    if (route === undefined) return new Response('not found', { status: 404 });
    const { body, bytes } = routes[route]!;
    if (bytes !== undefined) return new Response(Buffer.from(bytes), { status: 200 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
}

async function runtimeFor(opts: {
  keystore: Keystore;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  caseView?: Record<string, unknown>;
  adapter?: ModelAdapter;
}): Promise<NodeRuntime> {
  return buildRuntimeTest({
    config: {
      STELLAR_RPC_URL: 'http://rpc.test',
      STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
      CASE_MANAGER_ID: CONTRACT,
      GATEWAY_URL: 'http://gateway.test',
      IPFS_GATEWAY_URL: 'http://ipfs.test',
      NODE_KEYSTORE: '/unused/path/ks.json',
      NODE_SECRET: kp.secret(),
      EVALNET_MODEL: 'test-model',
      POLL_MS: 1000,
      NODE_ENDPOINT: '',
    },
    keystore: opts.keystore,
    keypair: kp,
    server: fakeServer({ caseView: opts.caseView }) as never,
    events: {
      async getEvents() {
        throw new Error('not used');
      },
      async getLatestLedger() {
        return { sequence: 1 };
      },
    } as never,
    model: opts.adapter ?? scriptedAdapter(),
    fetchImpl: opts.fetchImpl,
  });
}

const tmpKeystore = () => Keystore.loadOrCreate(join(mkdtempSync(join(tmpdir(), 'evalnet-run-')), 'ks.json'));

describe('processCase', () => {
  it('bonds, fetches, judges and stores the vote', async () => {
    const ks = await tmpKeystore();
    const { envelope, ciphertext } = sealEnvelope(CONTENT, { [OPERATOR]: ks.x25519Pk });
    envelope.ciphertext_cid = 'bafyok';
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: envelope },
      '/ipfs/bafyok': { bytes: ciphertext },
    });
    await ks.upsertSelected(1n, [OPERATOR], '0x' + 'aa'.repeat(32), OPERATOR);
    const rt = await runtimeFor({
      keystore: ks,
      fetchImpl: get,
      caseView: caseView(envelope.spec_hash, envelope.deliverable_hash),
    });

    expect(pendingCases(rt)).toEqual([1n]);
    const res = await processCase(rt, 1n);
    expect(res).toEqual({ outcome: 'judged', vote: 1, via: 'judge' });

    const rec = ks.getCase(1n)!;
    expect(rec.status).toBe('judged');
    expect(rec.vote).toBe(1);
    expect(rec.salt).toBeDefined();
    expect(rec.vote_commit).toBeDefined();
    expect(pendingCases(rt)).toEqual([]);
  });

  it('votes 0 without calling the model on hash mismatch', async () => {
    const ks = await tmpKeystore();
    const { envelope, ciphertext } = sealEnvelope(CONTENT, { [OPERATOR]: ks.x25519Pk });
    envelope.ciphertext_cid = 'bafybad';
    envelope.spec_hash = '0x' + '00'.repeat(32);
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: envelope },
      '/ipfs/bafybad': { bytes: ciphertext },
    });
    await ks.upsertSelected(1n, [OPERATOR], '0x' + 'aa'.repeat(32), OPERATOR);
    let modelCalled = 0;
    const adapter: ModelAdapter = {
      family: 'test',
      id: 'test-model',
      complete: async () => {
        modelCalled++;
        return '{"pass":true,"evidence":"ok"}';
      },
    };
    const rt = await runtimeFor({ keystore: ks, fetchImpl: get, adapter });
    const res = await processCase(rt, 1n);
    expect(res).toEqual({ outcome: 'judged', vote: 0, via: 'hash_mismatch' });
    expect(modelCalled).toBe(0);
    expect(ks.getCase(1n)?.vote).toBe(0);
  });

  it('is restart-safe: an already-bonded case continues at the judge stage', async () => {
    const ks = await tmpKeystore();
    const { envelope, ciphertext } = sealEnvelope(CONTENT, { [OPERATOR]: ks.x25519Pk });
    envelope.ciphertext_cid = 'bafyok2';
    const get = fakeGet({
      '/v1/cases/1/envelope': { body: envelope },
      '/ipfs/bafyok2': { bytes: ciphertext },
    });
    await ks.upsertSelected(1n, [OPERATOR], '0x' + 'aa'.repeat(32), OPERATOR);
    ks.markBonded(1n); // simulate a restart after the bond was posted
    await ks.save();
    const rt = await runtimeFor({
      keystore: ks,
      fetchImpl: get,
      caseView: caseView(envelope.spec_hash, envelope.deliverable_hash),
    });
    const res = await processCase(rt, 1n);
    expect(res).toEqual({ outcome: 'judged', vote: 1, via: 'judge' });
  });
});
