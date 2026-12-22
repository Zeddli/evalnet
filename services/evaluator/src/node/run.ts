/**
 * Evaluator node orchestrator (docs/build-plan.md T4-H2a + H2b):
 *
 *   watch ("case","selected") → post_bond → fetch + decrypt → judge
 *   → commit_ballot → reveal_ballot → finalize → claim
 *
 * H2a (bond → fetch → judge → store vote) runs with the operator key.
 * H2b (commit → reveal → finalize → claim) goes through the OpenZeppelin
 * Channels relayer so the operator key never signs the privacy-sensitive
 * calls. A testnet-only friendbot-funded throwaway fee-payer is the fallback.
 *
 * On a hash mismatch between the decrypted payload, the envelope and on-chain
 * get_case, the vote is 0 with evidence "hash mismatch" (IF-4) and the judge
 * model is not called.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { createSubmit, type SubmitFn } from './relayer.js';
import { createWorkerProver, type Prover } from './prover.js';
import { processPhases } from './phase.js';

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
  /** EvaluatorRegistry contract id (needed for commit-phase member lookup). */
  registryId: string;
  /** Privacy-preserving submitter for post-bond phases. */
  submit: SubmitFn;
  /** Plain-Node snarkjs prover (never runs under tsx). */
  prover: Prover;
  /** Max ledgers to jitter commit/reveal/claim. */
  phaseJitterMaxLedgers: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable GET for tests. */
  fetchImpl?: GetLike;
  log?: (msg: string) => void;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');
const KEYS_DIR = path.join(repoRoot, 'circuits', 'keys');
const SHA256SUMS_PATH = path.join(KEYS_DIR, 'SHA256SUMS');

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk: Buffer) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Verify circuits/keys/SHA256SUMS; refuse to run on mismatch or missing file. */
export async function verifyKeys(): Promise<void> {
  const sumsText = await readFile(SHA256SUMS_PATH, 'utf8');
  const expected = new Map<string, string>();
  for (const line of sumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [hash, filePart] = trimmed.split(/\s+/);
    if (hash && filePart) expected.set(path.basename(filePart), hash);
  }
  const required = ['ballot.wasm', 'ballot.zkey', 'claim.wasm', 'claim.zkey'];
  for (const name of required) {
    const want = expected.get(name);
    if (!want) throw new Error(`SHA256SUMS missing entry for ${name}`);
    const got = await sha256File(path.join(KEYS_DIR, name));
    if (got !== want) {
      throw new Error(
        `SHA256 mismatch for circuits/keys/${name}: expected ${want}, got ${got}`,
      );
    }
  }
}

/** Build the real runtime from the environment. */
export async function buildRuntime(config = loadConfig()): Promise<NodeRuntime> {
  await verifyKeys();
  const keystore = await Keystore.loadOrCreate(config.NODE_KEYSTORE);
  const keypair = Keypair.fromSecret(config.NODE_SECRET);
  const allowHttp = config.STELLAR_RPC_URL.startsWith('http:');
  const server = new rpc.Server(config.STELLAR_RPC_URL, { allowHttp, timeout: 30_000 });
  const model = createAdapterFromEnv({ model: config.EVALNET_MODEL });
  if (!model) {
    throw new Error(
      'no model adapter: EVALNET_MODEL_BACKEND=api requires keyed API adapters; use the codebuddy, antigravity or openrouter backend',
    );
  }
  const secrets = [
    config.NODE_SECRET,
    process.env.OPENROUTER_API_KEY ?? '',
    ...keystoreSecrets(keystore.snapshot()),
  ];
  const submit = createSubmit(config, server, config.STELLAR_NETWORK_PASSPHRASE, secrets, (msg) =>
    console.log(msg),
  );
  return {
    config,
    keystore,
    operator: keypair.publicKey(),
    keypair,
    events: server,
    server,
    model,
    secrets,
    registryId: config.REGISTRY_ID,
    submit,
    prover: createWorkerProver(),
    phaseJitterMaxLedgers: config.PHASE_JITTER_LEDGER_MAX,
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
  submit?: SubmitFn;
  prover?: Prover;
  phaseJitterMaxLedgers?: number;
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
    registryId: opts.config.REGISTRY_ID,
    submit:
      opts.submit ??
      (async () => {
        throw new Error('test submit not implemented');
      }),
    prover: opts.prover ?? createWorkerProver(),
    phaseJitterMaxLedgers: opts.phaseJitterMaxLedgers ?? 0,
    fetchImpl: opts.fetchImpl,
    now: opts.now,
    log: opts.log,
  };
}

export type ProcessResult =
  | { outcome: 'judged'; vote: 0 | 1; via: 'judge' | 'hash_mismatch' }
  | { outcome: 'bond_failed' | 'fetch_failed' | 'judge_failed'; error: string }
  | { outcome: 'skipped'; reason: string };

/** Post the bond of a selected case. Returns the redacted error, if any. */
async function bondCase(rt: NodeRuntime, caseId: bigint): Promise<string | undefined> {
  const log = rt.log ?? (() => {});
  if (rt.keystore.getCase(caseId)?.status !== 'selected') return undefined;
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
    return undefined;
  } catch (e) {
    const err = redact((e as Error).message, rt.secrets);
    log(`case ${caseId}: bond failed: ${err}`);
    return err;
  }
}

/**
 * Take one recorded case as far as H2a goes: bond → fetch → judge → store
 * vote. Restart-safe: each stage is idempotent or guarded by keystore
 * status, and an AlreadyBonded chain answer counts as bonded.
 */
export async function processCase(rt: NodeRuntime, caseId: bigint): Promise<ProcessResult> {
  const log = rt.log ?? (() => {});
  if (!rt.keystore.getCase(caseId)) {
    return { outcome: 'skipped', reason: 'case not recorded' };
  }

  const bondError = await bondCase(rt, caseId);
  if (bondError !== undefined) return { outcome: 'bond_failed', error: bondError };
  const record = rt.keystore.getCase(caseId)!;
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
    const view = onChain as { spec_hash?: unknown; deliverable_hash?: unknown } | null;
    // The hashes on chain are what the vote is about: never judge without them.
    if (!(view?.spec_hash instanceof Uint8Array) || !(view.deliverable_hash instanceof Uint8Array)) {
      throw new Error('get_case returned no spec_hash/deliverable_hash');
    }
    const expected = {
      specHash: '0x' + Buffer.from(view.spec_hash).toString('hex'),
      deliverableHash: '0x' + Buffer.from(view.deliverable_hash).toString('hex'),
    };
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
    }, { llmSamples: rt.config.EVALNET_LLM_SAMPLES });
    vote = output.vote === 1 ? 1 : 0;
    // Say why, but keep the evidence itself out of the log: it can quote the
    // confidential deliverable. An evaluator error is ours, so it is shown.
    const failed = output.per_criterion
      .filter((c) => !c.pass)
      .map((c) =>
        c.evidence.startsWith('evaluator error:')
          ? `${c.id}: no verdict, ${JSON.stringify(redact(c.evidence, rt.secrets).slice(0, 200))}`
          : `${c.id}: criterion not met`,
      );
    log(
      `case ${caseId}: judged vote ${vote}` +
        (failed.length > 0 ? ` (${failed.join('; ')})` : ' (all criteria pass)'),
    );
  } catch (e) {
    const err = redact((e as Error).message, rt.secrets);
    log(`case ${caseId}: judge failed: ${err}`);
    return { outcome: 'judge_failed', error: err };
  }

  if (rt.config.EVALNET_FAULTY_JUDGE === '1') {
    vote = vote === 1 ? 0 : 1;
    log(`case ${caseId}: FAULT DRILL, casting the opposite vote`);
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

/** Bond every new case before judging any: the bond window is short, a model can be slow. */
async function workCases(rt: NodeRuntime): Promise<void> {
  const pending = pendingCases(rt);
  for (const caseId of pending) await bondCase(rt, caseId);
  for (const caseId of pending) await processCase(rt, caseId);
  await processPhases(rt);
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
  await workCases(rt);
}

/**
 * `pnpm -C services/evaluator node:run` — watch forever. Runs H2a (bond,
 * fetch, judge) and then H2b (prove, commit, reveal, finalize, claim) through
 * the relayer each cycle.
 */
export async function main(): Promise<void> {
  const config = loadConfig();
  const rt = await buildRuntime(config);
  rt.log?.(`node ${rt.operator} watching case manager ${config.CASE_MANAGER_ID}`);
  rt.log?.(`  model ${rt.model.family}/${rt.model.id}, poll ${config.POLL_MS} ms`);
  rt.log?.(`  keystore ${config.NODE_KEYSTORE}, id_commit ${rt.keystore.idCommit}`);
  rt.log?.(`  registry ${config.REGISTRY_ID}`);
  rt.log?.(
    `  relayer ${config.OZ_RELAYER_API_KEY ? 'Channels' : 'no Channels key'}; fallback ${config.THROWAWAY_FEE_PAYER_FALLBACK ? 'enabled' : 'disabled'}`,
  );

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
      onCycle: () => workCases(rt),
    },
  );
}

if (process.argv[1]?.endsWith('run.ts')) {
  main().catch((e) => {
    console.error(redact(String(e?.stack ?? e), [process.env.NODE_SECRET ?? '']));
    process.exit(1);
  });
}
