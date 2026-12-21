/**
 * Evaluator node orchestrator, part 1 (docs/build-plan.md T4-H2a):
 *
 *   watch ("case","selected") → post_bond → fetch + decrypt → judge
 *   → store vote + fresh salt in the keystore (status "judged")
 *
 * It stops there: H2b proves the ballot and submits commit/reveal/claim
 * through the OpenZeppelin Relayer. On a hash mismatch between the
 * decrypted payload, the envelope and on-chain get_case, the vote is 0
 * with evidence "hash mismatch" (IF-4) and the judge model is not called.
 */
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { loadConfig, type Config } from './config.js';
import { Keystore, redact, keystoreSecrets } from './keystore.js';
import { pollOnce, runWatchLoop, postBond, type EventsRpc } from './watcher.js';
import { fetchAndVerifyCase, type GetLike } from './fetch.js';
import { getCase } from './stellar.js';
import { judge } from '../judge/judge.js';
import type { Deliverable } from '../judge/judge.js';
import { createAdapterFromEnv } from '../adapters/codebuddy.js';
import type { ModelAdapter } from '../adapters/types.js';

export interface NodeRuntime {
  config: Config;
  keystore: Keystore;
  operator: string;
  keypair: Keypair;
  events: EventsRpc;
  server: Pick<
    rpc.Server,
    'getAccount' | 'prepareTransaction' | 'sendTransaction' | 'getTransaction' | 'simulateTransaction'
  >;
  model: ModelAdapter;
  secrets: string[];
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable GET for tests. */
  fetchImpl?: GetLike;
  log?: (msg: string) => void;
}

/** Build the real runtime from the environment. */
export async function buildRuntime(config = loadConfig()): Promise<NodeRuntime> {
  const keystore = await Keystore.loadOrCreate(config.NODE_KEYSTORE);
  const keypair = Keypair.fromSecret(config.NODE_SECRET);
  const allowHttp = config.STELLAR_RPC_URL.startsWith('http:');
  const server = new rpc.Server(config.STELLAR_RPC_URL, { allowHttp, timeout: 30_000 });
  const model = createAdapterFromEnv({ model: config.EVALNET_MODEL });
  if (!model) {
    throw new Error(
      'no model adapter: EVALNET_MODEL_BACKEND=api requires keyed API adapters; use the codebuddy backend',
    );
  }
  return {
    config,
    keystore,
    operator: keypair.publicKey(),
    keypair,
    events: server,
    server,
    model,
    secrets: [config.NODE_SECRET, ...keystoreSecrets(keystore.snapshot())],
    log: (msg) => console.log(msg),
  };
}

/** Test-only constructor with injected deps (no env, no network). */
export function buildRuntimeTest(opts: {
  config: Config;
  keystore: Keystore;
  keypair: Keypair;
  server: NodeRuntime['server'];
  events: NodeRuntime['events'];
  model: ModelAdapter;
  fetchImpl?: GetLike;
  now?: () => number;
  log?: (msg: string) => void;
}): NodeRuntime {
  return {
    config: opts.config,
    keystore: opts.keystore,
    operator: opts.keypair.publicKey(),
    keypair: opts.keypair,
    events: opts.events,
    server: opts.server,
    model: opts.model,
    secrets: [opts.config.NODE_SECRET, ...keystoreSecrets(opts.keystore.snapshot())],
    fetchImpl: opts.fetchImpl,
    now: opts.now,
    log: opts.log,
  };
}

export type ProcessResult =
  | { outcome: 'judged'; vote: 0 | 1; via: 'judge' | 'hash_mismatch' }
  | { outcome: 'bond_failed' | 'fetch_failed' | 'judge_failed'; error: string }
  | { outcome: 'skipped'; reason: string };

/**
 * Take one recorded case as far as H2a goes: bond → fetch → judge → store
 * vote. Restart-safe: each stage is idempotent or guarded by keystore
 * status, and an AlreadyBonded chain answer counts as bonded.
 */
export async function processCase(rt: NodeRuntime, caseId: bigint): Promise<ProcessResult> {
  const log = rt.log ?? (() => {});
  let record = rt.keystore.getCase(caseId);
  if (!record) {
    return { outcome: 'skipped', reason: 'case not recorded' };
  }

  // --- bond ---
  if (record.status === 'selected') {
    try {
      const { txHash } = await postBond({
        server: rt.server,
        networkPassphrase: rt.config.STELLAR_NETWORK_PASSPHRASE,
        caseManagerId: rt.config.CASE_MANAGER_ID,
        keypair: rt.keypair,
        caseId,
        log,
      });
      rt.keystore.markBonded(caseId);
      await rt.keystore.save();
      log(`case ${caseId}: bond posted${txHash ? ` (tx ${txHash})` : ' (already bonded)'}`);
    } catch (e) {
      const err = redact((e as Error).message, rt.secrets);
      log(`case ${caseId}: bond failed: ${err}`);
      return { outcome: 'bond_failed', error: err };
    }
  }
  record = rt.keystore.getCase(caseId)!;
  if (record.status !== 'bonded' || record.vote !== undefined) {
    return { outcome: 'skipped', reason: `status ${record.status}` };
  }

  // --- fetch + verify ---
  let brief: unknown;
  let deliverable: Deliverable;
  try {
    const onChain = await getCase(
      rt.server,
      rt.config.STELLAR_NETWORK_PASSPHRASE,
      rt.config.CASE_MANAGER_ID,
      caseId,
    );
    const view = onChain as { spec_hash?: Buffer; deliverable_hash?: Buffer } | null;
    const expected =
      view?.spec_hash instanceof Buffer && view?.deliverable_hash instanceof Buffer
        ? {
            specHash: '0x' + view.spec_hash.toString('hex'),
            deliverableHash: '0x' + view.deliverable_hash.toString('hex'),
          }
        : null;
    const fetched = await fetchAndVerifyCase({
      gatewayUrl: rt.config.GATEWAY_URL,
      ipfsGatewayUrl: rt.config.IPFS_GATEWAY_URL,
      caseId,
      operator: rt.operator,
      x25519SkHex: rt.keystore.x25519SkHex,
      expected,
      fetchImpl: rt.fetchImpl,
    });
    if (fetched.kind === 'hash_mismatch') {
      // IF-4: vote reject with evidence "hash mismatch"; no model call.
      await storeVote(rt, caseId, 0);
      log(`case ${caseId}: ${fetched.reason}`);
      return { outcome: 'judged', vote: 0, via: 'hash_mismatch' };
    }
    brief = fetched.brief;
    deliverable = fetched.deliverable;
  } catch (e) {
    const err = redact((e as Error).message, rt.secrets);
    log(`case ${caseId}: fetch failed: ${err}`);
    return { outcome: 'fetch_failed', error: err };
  }

  // --- judge ---
  let vote: 0 | 1;
  try {
    const output = await judge(brief, deliverable!, {
      case_id: caseId.toString(),
      model: rt.model,
      now: rt.now?.() ?? Math.floor(Date.now() / 1000),
    });
    vote = output.vote === 1 ? 1 : 0;
    const failed = output.per_criterion.filter((c) => !c.pass).map((c) => c.id);
    log(
      `case ${caseId}: judged vote ${vote}` +
        (failed.length > 0 ? ` (failed: ${failed.join(', ')})` : ' (all criteria pass)'),
    );
  } catch (e) {
    const err = redact((e as Error).message, rt.secrets);
    log(`case ${caseId}: judge failed: ${err}`);
    return { outcome: 'judge_failed', error: err };
  }

  // --- store vote (H2b picks it up) ---
  await storeVote(rt, caseId, vote);
  return { outcome: 'judged', vote, via: 'judge' };
}

async function storeVote(rt: NodeRuntime, caseId: bigint, vote: 0 | 1): Promise<void> {
  await rt.keystore.setVote(caseId, vote);
  await rt.keystore.save();
}

/** Cases this node still has to take through H2a (bond and/or judge). */
export function pendingCases(rt: NodeRuntime): bigint[] {
  const out: bigint[] = [];
  for (const [id, rec] of Object.entries(rt.keystore.snapshot().cases)) {
    if (rec.status === 'selected' || (rec.status === 'bonded' && rec.vote === undefined)) {
      out.push(BigInt(id));
    }
  }
  return out.sort((a, b) => (a < b ? -1 : 1));
}

/** One full poll+work cycle (exported for tests). */
export async function runCycle(rt: NodeRuntime): Promise<void> {
  await pollOnce({
    events: rt.events,
    keystore: rt.keystore,
    operator: rt.operator,
    caseManagerId: rt.config.CASE_MANAGER_ID,
    log: rt.log,
  });
  for (const caseId of pendingCases(rt)) {
    await processCase(rt, caseId);
  }
}

/**
 * `pnpm -C services/evaluator node:run` — watch forever. H2b will extend
 * this loop with proving + commit/reveal/claim through the relayer.
 */
export async function main(): Promise<void> {
  const config = loadConfig();
  const rt = await buildRuntime(config);
  rt.log?.(`node ${rt.operator} watching case manager ${config.CASE_MANAGER_ID}`);
  rt.log?.(`  model ${rt.model.family}/${rt.model.id}, poll ${config.POLL_MS} ms`);
  rt.log?.(`  keystore ${config.NODE_KEYSTORE}, id_commit ${rt.keystore.idCommit}`);

  await runWatchLoop(
    {
      events: rt.events,
      keystore: rt.keystore,
      operator: rt.operator,
      caseManagerId: config.CASE_MANAGER_ID,
      log: rt.log,
      secrets: rt.secrets,
    },
    {
      pollMs: config.POLL_MS,
      onCycle: async () => {
        for (const caseId of pendingCases(rt)) {
          await processCase(rt, caseId);
        }
      },
    },
  );
}

if (process.argv[1]?.endsWith('run.ts')) {
  main().catch((e) => {
    console.error(redact(String(e?.stack ?? e), [process.env.NODE_SECRET ?? '']));
    process.exit(1);
  });
}
