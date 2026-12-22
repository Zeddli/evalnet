/**
 * Phase driver offline tests: fake RPC, fake relayer, fake prover.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Account, Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { buildRuntimeTest, type NodeRuntime } from '../src/node/run.js';
import { Keystore } from '../src/node/keystore.js';
import { processPhases } from '../src/node/phase.js';
import { createWitnessFakeProver, type ProveResponse } from '../src/node/prover.js';
import type { SubmitFn } from '../src/node/relayer.js';
import { toFieldBytes, buildMerkleTree } from '@evalnet/zk';

const CONTRACT = 'CACZ74SG7NYLRQXBM25O55IFROTOHVQJ247E4C2CNWHROGJ7PEACEZD5';
const kp = Keypair.random();
const OPERATOR = kp.publicKey();

const ROOT_HEX = '0x' + '33'.repeat(32);

/** A canned Soroban proof that satisfies the fake submitter. */
const FAKE_PROOF: ProveResponse['proof'] = {
  a: '0x' + 'aa'.repeat(64),
  b: '0x' + 'bb'.repeat(128),
  c: '0x' + 'cc'.repeat(64),
};

const FAKE_PROVER = createWitnessFakeProver(FAKE_PROOF);

interface FakeServerOpts {
  caseView?: Record<string, unknown>;
  evaluatorView?: Record<string, unknown>;
  winners?: unknown[];
}

function fakeServer(opts: FakeServerOpts = {}) {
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
      return { status: 'SUCCESS' };
    },
    async simulateTransaction(request: { operations: Array<{ func: { invokeContract: { functionName: { toString: () => string } } } }> }) {
      const fn = request.operations[0]?.func?.invokeContract?.functionName?.toString() ?? '';
      if (fn === 'get_case') {
        return { result: { retval: nativeToScVal(opts.caseView ?? {}) } };
      }
      if (fn === 'get_evaluator') {
        return { result: { retval: nativeToScVal(opts.evaluatorView ?? {}) } };
      }
      if (fn === 'get_winners') {
        return { result: { retval: nativeToScVal(opts.winners ?? []) } };
      }
      return { result: { retval: nativeToScVal(null) } };
    },
  };
}

function fakeSubmit(
  calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }>,
  opts: { throwOn?: string; txHash?: string } = {},
): SubmitFn {
  return async (contractId, fn, args) => {
    calls.push({ contractId, fn, args });
    if (opts.throwOn === fn) {
      throw new Error(`Error(Contract, #4)`);
    }
    return { txHash: opts.txHash ?? 'fake-hash' };
  };
}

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

async function runtimeFor(opts: {
  keystore: Keystore;
  caseView?: Record<string, unknown>;
  evaluatorView?: Record<string, unknown>;
  winners?: unknown[];
  submit?: SubmitFn;
  ledger?: number;
}): Promise<NodeRuntime> {
  const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
  const submit = opts.submit ?? fakeSubmit(calls);
  return buildRuntimeTest({
    config: baseConfig(),
    keystore: opts.keystore,
    keypair: kp,
    server: fakeServer({
      caseView: opts.caseView,
      evaluatorView: opts.evaluatorView,
      winners: opts.winners,
    }) as never,
    events: {
      async getEvents() {
        throw new Error('not used');
      },
      async getLatestLedger() {
        return { sequence: opts.ledger ?? 1000 };
      },
    } as never,
    model: { family: 'test', id: 'test-model', complete: async () => '' },
    submit,
    prover: FAKE_PROVER,
  });
}

const tmpKeystore = () =>
  Keystore.loadOrCreate(join(mkdtempSync(join(tmpdir(), 'evalnet-phase-')), 'ks.json'));

async function committeeRootHex(ks: Keystore): Promise<string> {
  const tree = await buildMerkleTree([BigInt(ks.idCommit)]);
  return toFieldBytes(tree.root);
}

async function caseView(
  ks: Keystore,
  overrides: Partial<Record<string, unknown>> = {},
): Promise<Record<string, unknown>> {
  return {
    case_id: 1n,
    phase: 3, // Committing
    members: [OPERATOR],
    committee_root: Buffer.from((await committeeRootHex(ks)).slice(2), 'hex'),
    deadlines: { seed: 10, bond: 20, commit: 100, reveal: 200, claim: 300 },
    bond: 1000000n,
    fee: 3000000n,
    outcome: 0,
    per_winner_payout: 0n,
    ...overrides,
  };
}

async function judgedRecord(ks: Keystore): Promise<void> {
  await ks.upsertSelected(1n, [OPERATOR], ROOT_HEX, OPERATOR);
  ks.markBonded(1n);
  await ks.setVote(1n, 1);
  // nullifier and vote_commit stay as the keystore computed them: the phase
  // driver refuses proofs whose public inputs differ from the record.
  await ks.save();
}

describe('processPhases happy path', () => {
  it('commits, reveals, finalizes and claims a winning case', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    let ledger = 50;
    const submit = fakeSubmit(calls);
    const evaluatorView = { id_commit: Buffer.from(ks.idCommit.slice(2), 'hex') };

    // 1) Committing phase -> commit_ballot.
    let rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks),
      evaluatorView,
      submit,
      ledger,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('committed');
    expect(calls.some((c) => c.fn === 'commit_ballot')).toBe(true);

    // 2) Revealing phase -> reveal_ballot.
    ledger = 150;
    rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 4 }),
      evaluatorView,
      submit,
      ledger,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('revealed');
    expect(calls.some((c) => c.fn === 'reveal_ballot')).toBe(true);

    // 3) Reveal deadline passed -> finalize.
    ledger = 250;
    rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 4, per_winner_payout: 2000000n }),
      evaluatorView,
      submit,
      ledger,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('finalized');
    expect(calls.some((c) => c.fn === 'finalize')).toBe(true);

    // 4) Finalized + winner -> claim.
    ledger = 350;
    const winners = [Buffer.from(ks.getCase(1n)!.nullifier.slice(2), 'hex')];
    rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, {
        phase: 5,
        per_winner_payout: 2000000n,
      }),
      evaluatorView,
      submit,
      winners,
      ledger,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('claimed');
    expect(calls.some((c) => c.fn === 'claim')).toBe(true);
  });
});

describe('processPhases restart safety', () => {
  it('resumes at committed and reveals', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n, 'old-commit-tx');
    await ks.save();

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 4 }),
      evaluatorView: {},
      submit: fakeSubmit(calls),
      ledger: 150,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('revealed');
    expect(calls.some((c) => c.fn === 'reveal_ballot')).toBe(true);
  });

  it('resumes at revealed and finalizes', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n);
    ks.markRevealed(1n, 'old-reveal-tx');
    await ks.save();

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 4 }),
      evaluatorView: {},
      submit: fakeSubmit(calls),
      ledger: 250,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('finalized');
    expect(calls.some((c) => c.fn === 'finalize')).toBe(true);
  });

  it('resumes at finalized as non-winner and marks claimed without submitting', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n);
    ks.markRevealed(1n);
    ks.markFinalized(1n);
    await ks.save();

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 5, per_winner_payout: 2000000n }),
      evaluatorView: {},
      submit: fakeSubmit(calls),
      winners: [Buffer.from('00'.repeat(32), 'hex')],
      ledger: 350,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('claimed');
    expect(calls.some((c) => c.fn === 'claim')).toBe(false);
  });
});

describe('processPhases edge cases', () => {
  it('aborts commit when the recomputed committee root does not match', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const evaluatorView = { id_commit: Buffer.from(ks.idCommit.slice(2), 'hex') };
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { committee_root: Buffer.from('ff'.repeat(32), 'hex') }),
      evaluatorView,
      submit: fakeSubmit(calls),
      ledger: 50,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('judged');
    expect(calls.some((c) => c.fn === 'commit_ballot')).toBe(false);
  });

  it('submits close_bonding when bond deadline passed while still in Bonding', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 2 }), // Bonding
      evaluatorView: {},
      submit: fakeSubmit(calls),
      ledger: 50, // > bond deadline (20)
    });
    await processPhases(rt);
    expect(calls.some((c) => c.fn === 'close_bonding')).toBe(true);
  });

  it('tolerates WrongPhase on finalize as already-finalized', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n);
    ks.markRevealed(1n);
    await ks.save();

    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 4 }),
      evaluatorView: {},
      submit: fakeSubmit(calls, { throwOn: 'finalize' }),
      ledger: 250,
    });
    await processPhases(rt);
    expect(ks.getCase(1n)!.status).toBe('finalized');
    expect(calls.some((c) => c.fn === 'finalize')).toBe(true);
  });

  it('claims with the note secret persisted at selection, on every attempt', async () => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n);
    ks.markRevealed(1n);
    ks.markFinalized(1n);
    await ks.save();
    const persisted = ks.getCase(1n)!.note_secret;

    let secretBeforeSubmit: string | undefined;
    const calls: Array<{ contractId: string; fn: string; args: xdr.ScVal[] }> = [];
    const submit: SubmitFn = async (contractId, fn, args) => {
      if (fn === 'claim') {
        secretBeforeSubmit = ks.getCase(1n)!.note_secret;
      }
      calls.push({ contractId, fn, args });
      return { txHash: 'claim-hash' };
    };
    const winners = [Buffer.from(ks.getCase(1n)!.nullifier.slice(2), 'hex')];
    const rt = await runtimeFor({
      keystore: ks,
      caseView: await caseView(ks, { phase: 5, per_winner_payout: 2000000n }),
      evaluatorView: {},
      submit,
      winners,
      ledger: 350,
    });
    await processPhases(rt);
    expect(calls.some((c) => c.fn === 'claim')).toBe(true);
    // Never regenerated: a lost response + retry must reuse the same secret,
    // or the on-chain note would commit to a secret the node no longer has.
    expect(secretBeforeSubmit).toBe(persisted);
    expect(ks.getCase(1n)!.note_secret).toBe(persisted);
  });
});

describe('early finalize', () => {
  const finalizeCalls = async (approve: number): Promise<number> => {
    const ks = await tmpKeystore();
    await judgedRecord(ks);
    ks.markCommitted(1n);
    ks.markRevealed(1n);
    await ks.save();
    let calls = 0;
    const view = await caseView(ks, { phase: 4, approve, reject: 0 });
    const rt = await runtimeFor({
      keystore: ks,
      caseView: view,
      ledger: 1, // before every deadline
      submit: async (_contractId, fn) => {
        if (fn === 'finalize') calls++;
        return { txHash: 'h' };
      },
    });
    await processPhases(rt);
    return calls;
  };

  it('finalizes before the reveal deadline only when every member revealed', async () => {
    expect(await finalizeCalls(1)).toBe(1);
    expect(await finalizeCalls(0)).toBe(0);
  });
});
