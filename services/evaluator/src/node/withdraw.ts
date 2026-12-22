/**
 * CLI: withdraw claimed payouts from the PayoutPool to fresh addresses.
 *
 *   pnpm -C services/evaluator node:withdraw --to <G…|C…> [--to <G…|C…> …] \
 *     [--max-delay <seconds>] [--allow-small-set] [--dry-run]
 *
 * One note goes to each address: two notes paid to one address are linked.
 * Safe while the node is running: the keystore is only read. Whether a note
 * was withdrawn is decided by the pool (`is_spent`), so a rerun is harmless.
 *
 * What this hides: which evaluator (and which case) a withdrawal belongs to,
 * among the pool's notes of the same amount. It does not hide that from the
 * RPC server or relayer an operator uses for everything else.
 */
import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Address, hash, Keypair, nativeToScVal, rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import { NOTE_TREE_DEPTH, notePath, poseidon, toFieldBytes } from '@evalnet/zk';
import { bytesToHex, hexToBytes, type Hex } from './bytes.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { Keystore, keystoreSecrets, redact } from './keystore.js';
import { assertPublicInputs, proofToScVal } from './phase.js';
import { createWorkerProver, type Prover } from './prover.js';
import { createSubmit, type SubmitFn } from './relayer.js';
import { readContractFn } from './stellar.js';

const LEAF_PAGE = 100;
/** Below this many same-amount notes a withdrawal is close to public. */
export const MIN_ANONYMITY_SET = 4;

export interface WithdrawDeps {
  config: Pick<Config, 'STELLAR_NETWORK_PASSPHRASE' | 'CASE_MANAGER_ID'>;
  poolId: string;
  keystore: Keystore;
  /** The operator account, which must never be a recipient. */
  operator: string;
  server: Pick<rpc.Server, 'simulateTransaction' | 'getEvents' | 'getHealth'>;
  prover: Prover;
  submit: SubmitFn;
  log: (msg: string) => void;
  /** Waits a random time before each withdrawal; tests replace it. */
  pause: () => Promise<void>;
}

export interface WithdrawOptions {
  recipients: readonly string[];
  allowSmallSet?: boolean;
  dryRun?: boolean;
}

interface Note {
  secret: bigint;
  ballotNullifier: bigint;
  nullifier: Hex;
  amount: bigint;
}

const bytesArg = (hex: Hex): xdr.ScVal =>
  nativeToScVal(Buffer.from(hexToBytes(hex)), { type: 'bytes' });

/** The pool's `recipient_hash`: sha256(xdr(recipient) || xdr(pool)), first byte 0. */
export function recipientHash(recipient: string, poolId: string): Hex {
  const digest = Buffer.from(
    hash(
      Buffer.concat(
        [recipient, poolId].map((a) => Buffer.from(new Address(a).toScVal().toXDR('raw'))),
      ),
    ),
  );
  digest[0] = 0;
  return bytesToHex(digest);
}

/** Withdraws one unspent note to each recipient; returns the tx hashes. */
export async function withdrawNotes(deps: WithdrawDeps, opts: WithdrawOptions): Promise<string[]> {
  const recipients = opts.recipients;
  if (new Set(recipients).size !== recipients.length) {
    throw new Error('each note needs its own address: --to addresses must differ');
  }
  for (const to of recipients) {
    new Address(to); // throws on a malformed address
    if (to === deps.operator) {
      throw new Error('refusing to withdraw to the operator account: that would reveal the evaluator');
    }
    if (to === deps.poolId) throw new Error('refusing to withdraw to the pool itself');
  }

  const notes = shuffle(await unspentNotes(deps));
  if (notes.length === 0) {
    deps.log('nothing to withdraw');
    return [];
  }
  if (notes.length < recipients.length) {
    deps.log(`${notes.length} note(s) to withdraw for ${recipients.length} addresses`);
  }
  const chosen = notes.slice(0, recipients.length);

  const amounts = await insertedAmounts(deps);
  for (const { amount } of chosen) {
    const set = amounts.filter((a) => a === amount).length;
    if (set >= MIN_ANONYMITY_SET) continue;
    const warning = `only ${set} recent pool note(s) of ${amount}: the withdrawal is easy to link to its claim`;
    if (!opts.allowSmallSet) {
      throw new Error(`${warning}. Wait for more payouts, or pass --allow-small-set`);
    }
    deps.log(`warning: ${warning}`);
  }

  const hashes: string[] = [];
  for (const [i, note] of chosen.entries()) {
    if (!opts.dryRun) await deps.pause();
    const txHash = await withdrawOne(deps, note, recipients[i]!, opts.dryRun ?? false);
    if (txHash) hashes.push(txHash);
  }
  return hashes;
}

async function withdrawOne(
  deps: WithdrawDeps,
  note: Note,
  to: string,
  dryRun: boolean,
): Promise<string | null> {
  const recipient = recipientHash(to, deps.poolId);
  const onChain = bytesToHex(
    (await readPool(deps, 'recipient_hash', [new Address(to).toScVal()])) as Uint8Array,
  );
  if (onChain !== recipient) throw new Error('recipient hash differs from the pool contract');

  // The pool accepts its 32 latest roots, so a note landing meanwhile is fine.
  const leaves = await poolLeaves(deps);
  const root = toFieldBytes((await notePath(leaves, 0)).root);
  if (!(await readPool(deps, 'is_known_root', [bytesArg(root)]))) {
    throw new Error('the note tree rebuilt from the pool does not match its root');
  }

  const { proof, publicInputs } = await deps.prover.prove({
    circuit: 'withdraw',
    input: {
      noteSecret: note.secret.toString(),
      ballotNullifier: note.ballotNullifier.toString(),
      amount: note.amount.toString(),
      recipient: BigInt(recipient).toString(),
      leaves: leaves.map(String),
    },
  });
  assertPublicInputs('withdraw', publicInputs, [
    root,
    note.nullifier,
    recipient,
    toFieldBytes(note.amount),
  ]);
  if (dryRun) {
    deps.log(`dry run: would withdraw ${note.amount} to ${to}`);
    return null;
  }
  const { txHash } = await deps.submit(deps.poolId, 'withdraw', [
    bytesArg(root),
    bytesArg(note.nullifier),
    new Address(to).toScVal(),
    nativeToScVal(note.amount, { type: 'i128' }),
    proofToScVal(proof),
  ]);
  deps.log(`withdrew ${note.amount} (tx ${txHash})`);
  return txHash;
}

/** This node's claimed notes that are in the pool and not yet spent. */
async function unspentNotes(deps: WithdrawDeps): Promise<Note[]> {
  const leaves = new Set(await poolLeaves(deps));
  const notes: Note[] = [];
  for (const [caseId, rec] of Object.entries(deps.keystore.snapshot().cases)) {
    // "claimed" also covers lost cases and older deployments; the pool decides.
    if (rec.status !== 'claimed') continue;
    let amount: bigint;
    try {
      const view = (await readContractFn({
        server: deps.server,
        networkPassphrase: deps.config.STELLAR_NETWORK_PASSPHRASE,
        contractId: deps.config.CASE_MANAGER_ID,
        fn: 'get_case',
        args: [nativeToScVal(BigInt(caseId), { type: 'u64' })],
      })) as { per_winner_payout: bigint };
      amount = BigInt(view.per_winner_payout);
    } catch (e) {
      // CaseNotFound: a case of an older deployment.
      if (!/Error\(Contract, #3\)/.test((e as Error).message)) throw e;
      deps.log(`case ${caseId}: not on this CaseManager, skipped`);
      continue;
    }
    const secret = BigInt(rec.note_secret);
    const ballotNullifier = BigInt(rec.nullifier);
    if (!leaves.has(await poseidon([secret, amount, ballotNullifier]))) continue;
    const nullifier = toFieldBytes(await poseidon([secret, ballotNullifier]));
    if (await readPool(deps, 'is_spent', [bytesArg(nullifier)])) continue;
    notes.push({ secret, ballotNullifier, nullifier, amount });
  }
  return notes;
}

async function poolLeaves(deps: WithdrawDeps): Promise<bigint[]> {
  const leaves: bigint[] = [];
  while (leaves.length < 2 ** NOTE_TREE_DEPTH) {
    const page = (await readPool(deps, 'get_leaves', [
      nativeToScVal(leaves.length, { type: 'u32' }),
      nativeToScVal(LEAF_PAGE, { type: 'u32' }),
    ])) as Uint8Array[];
    leaves.push(...page.map((b) => BigInt(bytesToHex(b))));
    if (page.length < LEAF_PAGE) break;
  }
  return leaves;
}

/**
 * Amounts of the notes inserted within the RPC's event retention (~7 days).
 * Older notes are not counted, so the anonymity set is never overstated by age.
 */
async function insertedAmounts(deps: WithdrawDeps): Promise<bigint[]> {
  const topics = ['note', 'inserted'].map((t) => xdr.ScVal.scvSymbol(t).toXDR('base64'));
  const filters: rpc.Api.EventFilter[] = [
    { type: 'contract', contractIds: [deps.poolId], topics: [topics] },
  ];
  const { oldestLedger } = await deps.server.getHealth();
  const amounts: bigint[] = [];
  let page = await deps.server.getEvents({ startLedger: oldestLedger + 10, filters, limit: 100 });
  for (;;) {
    for (const ev of page.events) {
      // NoteInserted data: [index, note_commit, amount, root].
      const data = scValToNative(ev.value) as unknown[];
      amounts.push(BigInt(data[2] as bigint));
    }
    // The cursor is where the scan stopped; an empty page may have more after it.
    const scannedTo = Number(BigInt(page.cursor.split('-')[0]!) >> 32n);
    if (page.events.length < 100 && scannedTo >= page.latestLedger) return amounts;
    const cursor = page.cursor;
    page = await deps.server.getEvents({ cursor, filters, limit: 100 });
    if (page.cursor === cursor) return amounts;
  }
}

function readPool(deps: WithdrawDeps, fn: string, args: xdr.ScVal[]): Promise<unknown> {
  return readContractFn({
    server: deps.server,
    networkPassphrase: deps.config.STELLAR_NETWORK_PASSPHRASE,
    contractId: deps.poolId,
    fn,
    args,
  });
}

function shuffle<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

export function parseArgs(argv: readonly string[]): WithdrawOptions & { maxDelaySeconds: number } {
  const recipients: string[] = [];
  let maxDelaySeconds = 120;
  let allowSmallSet = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--allow-small-set') allowSmallSet = true;
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--to' || a === '--max-delay') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`missing value for ${a}`);
      if (a === '--to') recipients.push(v);
      else if (/^\d{1,5}$/.test(v)) maxDelaySeconds = Number(v);
      else throw new Error(`--max-delay must be 0..99999 seconds, got ${v}`);
    } else throw new Error(`unknown argument ${a}`);
  }
  if (recipients.length === 0) {
    throw new Error(
      'usage: node:withdraw --to <G…|C…> [--to …] [--max-delay <s>] [--allow-small-set] [--dry-run]',
    );
  }
  return { recipients, maxDelaySeconds, allowSmallSet, dryRun };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  if (!config.PAYOUT_POOL_ID) throw new ConfigError('PAYOUT_POOL_ID is required for node:withdraw');
  const keystore = await Keystore.loadOrCreate(config.NODE_KEYSTORE);
  const secrets = [
    config.NODE_SECRET,
    ...(config.OZ_RELAYER_API_KEY ? [config.OZ_RELAYER_API_KEY] : []),
    ...keystoreSecrets(keystore.snapshot()),
  ];
  const log = (msg: string): void => console.log(redact(msg, secrets));
  const server = new rpc.Server(config.STELLAR_RPC_URL, {
    allowHttp: config.STELLAR_RPC_URL.startsWith('http:'),
    timeout: 30_000,
  });
  try {
    await withdrawNotes(
      {
        config,
        poolId: config.PAYOUT_POOL_ID,
        keystore,
        operator: Keypair.fromSecret(config.NODE_SECRET).publicKey(),
        server,
        prover: createWorkerProver(),
        submit: createSubmit(config, server, config.STELLAR_NETWORK_PASSPHRASE, secrets, log),
        log,
        pause: () => sleep(randomInt(opts.maxDelaySeconds * 1000 + 1)),
      },
      opts,
    );
  } catch (e) {
    console.error(redact(`withdraw failed: ${(e as Error).message}`, secrets));
    process.exit(1);
  }
}

if (process.argv[1]?.endsWith('withdraw.ts')) {
  main().catch((e) => {
    console.error(redact(String((e as Error)?.message ?? e), [process.env.NODE_SECRET ?? '']));
    process.exit(1);
  });
}
