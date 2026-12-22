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
import {
  buildRuntimeTest,
  pendingCases,
  processCase,
  runCycle,
  type NodeRuntime, verifyKeys } from '../src/node/run.js';
import { Keystore } from '../src/node/keystore.js';
import { sealEnvelope } from '../src/envelope.js';
import { testBrief } from './envelope.test.js';
import type { ModelAdapter } from '../src/adapters/types.js';
import { createWitnessFakeProver } from '../src/node/prover.js';
import type { SubmitFn } from '../src/node/relayer.js';
import { buildMerkleTree, toFieldBytes } from '@evalnet/zk';

const CONTRACT = 'CBSQFD7IJH34F3YMHAXDUILYNGCGGPB6VHU4T2IWJ7F3BZU5NQQHSOMY';
const kp = Keypair.random();
const OPERATOR = kp.publicKey();

function baseConfig() {
  return {
    STELLAR_RPC_URL: 'http://rpc.test',
    STELLAR_NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
    CASE_MANAGER_ID: CONTRACT,
    REGISTRY_ID: CONTRACT,
    GATEWAY_URL: 'http://gateway.test',
    IPFS_GATEWAY_URL: 'http://ipfs.test',
    NODE_KEYSTORE: '/unused/path/ks.json',
    NODE_SECRET: kp.secret(),
    EVALNET_MODEL: 'test-model',
    POLL_MS: 1000,
    NODE_ENDPOINT: '',
    OZ_RELAYER_BASE_URL: 'https://channels.openzeppelin.com/testnet',
    OZ_RELAYER_TIMEOUT_MS: 30000,
    FRIENDBOT_URL: 'https://friendbot.stellar.org',
    THROWAWAY_FEE_PAYER_FALLBACK: false,
    PHASE_JITTER_LEDGER_MAX: 0,
    EVALNET_LLM_SAMPLES: 3,
    EVALNET_FAULTY_JUDGE: '0' as const,
  };
}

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
      REGISTRY_ID: CONTRACT,
      GATEWAY_URL: 'http://gateway.test',
      IPFS_GATEWAY_URL: 'http://ipfs.test',
      NODE_KEYSTORE: '/unused/path/ks.json',
      NODE_SECRET: kp.secret(),
      EVALNET_MODEL: 'test-model',
      POLL_MS: 1000,
      NODE_ENDPOINT: '',
      OZ_RELAYER_BASE_URL: 'https://channels.openzeppelin.com/testnet',
      OZ_RELAYER_TIMEOUT_MS: 30000,
      FRIENDBOT_URL: 'https://friendbot.stellar.org',
      THROWAWAY_FEE_PAYER_FALLBACK: false,
      PHASE_JITTER_LEDGER_MAX: 0,
      EVALNET_LLM_SAMPLES: 3,
      EVALNET_FAULTY_JUDGE: '0',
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
    const rt = await runtimeFor({
      keystore: ks,
      fetchImpl: get,
      adapter,
      caseView: caseView(envelope.spec_hash, envelope.deliverable_hash),
    });
    const res = await processCase(rt, 1n);
    expect(res).toEqual({ outcome: 'judged', vote: 0, via: 'hash_mismatch' });
    expect(modelCalled).toBe(0);
    expect(ks.getCase(1n)?.vote).toBe(0);
  });

  it('logs whether a reject is a real verdict or a judge that never answered', async () => {
    const logged = async (complete: () => Promise<string>): Promise<string> => {
      const ks = await tmpKeystore();
      const brief: typeof testBrief = {
        ...testBrief,
        criteria: [{ id: 'c1', text: 'Answers the question', must: true, check: 'llm' }],
      };
      const { envelope, ciphertext } = sealEnvelope(
        { ...CONTENT, brief },
        { [OPERATOR]: ks.x25519Pk },
      );
      envelope.ciphertext_cid = 'bafywhy';
      const get = fakeGet({
        '/v1/cases/1/envelope': { body: envelope },
        '/ipfs/bafywhy': { bytes: ciphertext },
      });
      await ks.upsertSelected(1n, [OPERATOR], '0x' + 'aa'.repeat(32), OPERATOR);
      const rt = await runtimeFor({
        keystore: ks,
        fetchImpl: get,
        adapter: { family: 'test', id: 'test-model', complete },
        caseView: caseView(envelope.spec_hash, envelope.deliverable_hash),
      });
      const lines: string[] = [];
      const res = await processCase({ ...rt, log: (m: string) => void lines.push(m) }, 1n);
      expect(res).toMatchObject({ outcome: 'judged', vote: 0 });
      return lines.join('\n');
    };
    const said = await logged(async () => '{"pass":false,"evidence":"SECRET-QUOTE"}');
    expect(said).toContain('criterion not met');
    expect(said).not.toContain('SECRET-QUOTE');
    const silent = await logged(async () => {
      throw new Error('429 upstream');
    });
    expect(silent).toContain('no verdict');
    expect(silent).toContain('429 upstream');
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

describe('several cases at once', () => {
  it('bonds every case before judging, and a faulty judge casts the opposite vote', async () => {
    const ks = await tmpKeystore();
    const { envelope, ciphertext } = sealEnvelope(CONTENT, { [OPERATOR]: ks.x25519Pk });
    envelope.ciphertext_cid = 'bafymany';
    for (const id of [1n, 2n]) await ks.upsertSelected(id, [OPERATOR], '0x' + 'aa'.repeat(32), OPERATOR);
    const lines: string[] = [];
    const rt = await runtimeFor({
      keystore: ks,
      fetchImpl: fakeGet({ '/envelope': { body: envelope }, '/ipfs/bafymany': { bytes: ciphertext } }),
      caseView: caseView(envelope.spec_hash, envelope.deliverable_hash),
    });
    rt.config.EVALNET_FAULTY_JUDGE = '1';
    rt.events = {
      getEvents: async () => ({ events: [], latestLedger: 1, oldestLedger: 1, cursor: '' }),
      getLatestLedger: async () => ({ sequence: 1 }),
    } as never;
    rt.log = (m) => void lines.push(m);
    await runCycle(rt);

    const at = (text: string) => lines.findIndex((l) => l.startsWith(text));
    expect(at('case 2: bond posted')).toBeGreaterThan(-1);
    expect(at('case 2: bond posted')).toBeLessThan(at('case 1: judged vote 1'));
    expect([ks.getCase(1n)?.vote, ks.getCase(2n)?.vote]).toEqual([0, 0]);
  });
});

describe('runCycle', () => {
  it('runs H2a then drives the phase driver for judged cases', async () => {
    const ks = await tmpKeystore();
    await ks.upsertSelected(1n, [OPERATOR], ks.idCommit, OPERATOR);
    ks.markBonded(1n);
    await ks.setVote(1n, 1);
    await ks.save();

    const tree = await buildMerkleTree([BigInt(ks.idCommit)]);
    const rootHex = toFieldBytes(tree.root);

    const submitted: Array<{ fn: string }> = [];
    const submit: SubmitFn = async (_contractId, fn) => {
      submitted.push({ fn });
      return { txHash: 'fake-hash' };
    };

    const server = {
      ...fakeServer(),
      async simulateTransaction(request: {
        operations: Array<{ func: { invokeContract: { functionName: { toString: () => string } } } }>;
      }) {
        const fn =
          request.operations[0]?.func?.invokeContract?.functionName?.toString() ?? '';
        if (fn === 'get_case') {
          return {
            result: {
              retval: nativeToScVal({
                case_id: 1n,
                phase: 3,
                members: [OPERATOR],
                committee_root: Buffer.from(rootHex.slice(2), 'hex'),
                deadlines: { seed: 10, bond: 20, commit: 100, reveal: 200, claim: 300 },
                bond: 1000000n,
                fee: 3000000n,
                outcome: 0,
                per_winner_payout: 0n,
              }),
            },
          };
        }
        if (fn === 'get_evaluator') {
          return {
            result: {
              retval: nativeToScVal({
                id_commit: Buffer.from(ks.idCommit.slice(2), 'hex'),
              }),
            },
          };
        }
        return { result: { retval: nativeToScVal(null) } };
      },
    };

    const rt = buildRuntimeTest({
      config: baseConfig(),
      keystore: ks,
      keypair: kp,
      server: server as never,
      events: {
        async getEvents() {
          return { events: [], latestLedger: 1, oldestLedger: 1, cursor: '' };
        },
        async getLatestLedger() {
          return { sequence: 50 };
        },
      } as never,
      model: scriptedAdapter(),
      submit,
      prover: createWitnessFakeProver({
        a: '0x' + 'aa'.repeat(64),
        b: '0x' + 'bb'.repeat(128),
        c: '0x' + 'cc'.repeat(64),
      }),
    });

    await runCycle(rt);
    expect(submitted.some((s) => s.fn === 'commit_ballot')).toBe(true);
  });
});

describe('verifyKeys', () => {
  it('accepts the committed canonical key set', async () => {
    await expect(verifyKeys()).resolves.toBeUndefined();
  });
});
