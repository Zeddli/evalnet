/**
 * Evaluator node post-bond phase driver (T4-H2b).
 *
 * Drives each judged case through commit → reveal → finalize → claim using
 * the privacy-preserving relayer path. All errors are redacted before logging.
 */
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import {
  buildMerkleTree,
  toFieldBytes,
  type Hex,
  type SorobanProof,
} from '@evalnet/zk';
import type { NodeRuntime } from './run.js';
import type { ProveResponse } from './prover.js';
import { redact, type CaseRecord } from './keystore.js';
import { readContractFn } from './stellar.js';
import { hexToBytes } from './bytes.js';

// IF-2 phase codes.
const PHASE_BONDING = 2;
const PHASE_COMMITTING = 3;
const PHASE_REVEALING = 4;
const PHASE_FINALIZED = 5;

// IF-2 error codes used for idempotency.
const ERR_NULLIFIER_USED = '#10';
const ERR_WRONG_PHASE = '#4';
const ERR_ALREADY_CLAIMED = '#16';

interface CaseView {
  case_id: bigint;
  phase: number;
  members: string[];
  committee_root: Uint8Array;
  deadlines: { seed: number; bond: number; commit: number; reveal: number; claim: number };
  bond: bigint;
  fee: bigint;
  approve: number;
  reject: number;
  outcome: number;
  per_winner_payout: bigint;
}

interface EvaluatorView {
  id_commit: Uint8Array;
}

function bufferToHex(b: Uint8Array | unknown): Hex {
  if (b instanceof Uint8Array) return '0x' + Buffer.from(b).toString('hex');
  throw new Error(`expected Uint8Array, got ${typeof b}`);
}

function caseViewFromNative(n: unknown): CaseView {
  const v = n as Record<string, unknown>;
  return {
    case_id: v.case_id as bigint,
    phase: Number(v.phase),
    members: (v.members as string[]) ?? [],
    committee_root: v.committee_root as Buffer,
    deadlines: v.deadlines as CaseView['deadlines'],
    bond: BigInt(v.bond as bigint | string | number),
    fee: BigInt(v.fee as bigint | string | number),
    approve: Number(v.approve),
    reject: Number(v.reject),
    outcome: Number(v.outcome),
    // IF-2 CaseView.per_winner_payout: 0 until finalized; the claim proof's amount.
    per_winner_payout: BigInt(v.per_winner_payout as bigint | string | number),
  };
}

/** Non-terminal statuses that processPhases should advance. */
const ACTIVE_PHASE_STATUSES: ReadonlyArray<
  'judged' | 'committed' | 'revealed' | 'finalized'
> = ['judged', 'committed', 'revealed', 'finalized'];

function isActiveStatus(
  status: CaseRecord['status'],
): status is 'judged' | 'committed' | 'revealed' | 'finalized' {
  return ACTIVE_PHASE_STATUSES.includes(status as never);
}

/** Drive every non-terminal case forward one step per cycle. */
export async function processPhases(rt: NodeRuntime): Promise<void> {
  const snap = rt.keystore.snapshot();
  const ids = Object.keys(snap.cases)
    .map((id) => BigInt(id))
    .filter((id) => {
      const rec = snap.cases[id.toString()];
      return rec && isActiveStatus(rec.status);
    })
    .sort((a, b) => (a < b ? -1 : 1));

  for (const caseId of ids) {
    try {
      await processPhaseCase(rt, caseId);
    } catch (e) {
      const err = redact((e as Error).message, rt.secrets);
      rt.log?.(`case ${caseId}: phase error: ${err}`);
    }
  }
}

async function processPhaseCase(
  rt: NodeRuntime,
  caseId: bigint,
): Promise<void> {
  const rec = rt.keystore.getCase(caseId);
  if (!rec) return;

  const caseViewNative = await getCase(rt, caseId);
  if (!caseViewNative) {
    rt.log?.(`case ${caseId}: not found on chain`);
    return;
  }
  const caseView = caseViewFromNative(caseViewNative);
  const currentLedger = await getCurrentLedger(rt);

  if (rec.status === 'judged') {
    await maybeCloseBonding(rt, caseView, caseId, currentLedger);
    if (caseView.phase === PHASE_COMMITTING) {
      await commit(rt, caseView, caseId, currentLedger);
    }
    return;
  }

  if (rec.status === 'committed') {
    if (
      caseView.phase === PHASE_REVEALING ||
      (caseView.phase === PHASE_COMMITTING && currentLedger > caseView.deadlines.commit)
    ) {
      await reveal(rt, caseView, caseId, currentLedger);
    }
    return;
  }

  if (rec.status === 'revealed') {
    // The contract finalizes early once every member has revealed.
    const allRevealed =
      caseView.members.length > 0 &&
      caseView.approve + caseView.reject === caseView.members.length;
    if (
      caseView.phase === PHASE_REVEALING &&
      (allRevealed || currentLedger > caseView.deadlines.reveal)
    ) {
      await finalize(rt, caseId);
    } else if (caseView.phase === PHASE_FINALIZED) {
      // Already finalized by someone else; move on.
      rt.keystore.markFinalized(caseId);
      await rt.keystore.save();
    }
    return;
  }

  if (rec.status === 'finalized') {
    if (caseView.phase === PHASE_FINALIZED) {
      await claim(rt, caseView, caseId, currentLedger);
    }
  }
}

async function maybeCloseBonding(
  rt: NodeRuntime,
  caseView: CaseView,
  caseId: bigint,
  currentLedger: number,
): Promise<void> {
  if (caseView.phase !== PHASE_BONDING) return;
  if (currentLedger <= caseView.deadlines.bond) return;

  await rt.submit(rt.config.CASE_MANAGER_ID, 'close_bonding', [
    nativeToScVal(caseId, { type: 'u64' }),
  ]);
  rt.log?.(`case ${caseId}: close_bonding submitted (bond deadline passed)`);
}

async function commit(
  rt: NodeRuntime,
  caseView: CaseView,
  caseId: bigint,
  currentLedger: number,
): Promise<void> {
  // Apply jitter once.
  const rec = rt.keystore.getCase(caseId)!;
  if (rec.commit_at_ledger === undefined) {
    const jitter = randomLedgerJitter(rt.phaseJitterMaxLedgers);
    rt.keystore.setJitter(caseId, 'commit', currentLedger + jitter);
    await rt.keystore.save();
  }
  if (currentLedger < rec.commit_at_ledger!) {
    return;
  }

  // Fetch id_commit for every member and locate our own leaf index.
  const idCommits: bigint[] = [];
  let memberIndex = -1;
  for (let i = 0; i < caseView.members.length; i++) {
    const member = caseView.members[i]!;
    const evalView = (await readContractFn({
      server: rt.server,
      networkPassphrase: rt.config.STELLAR_NETWORK_PASSPHRASE,
      contractId: rt.registryId,
      fn: 'get_evaluator',
      args: [new Address(member).toScVal()],
    })) as EvaluatorView | null;
    if (!evalView || !(evalView.id_commit instanceof Uint8Array)) {
      throw new Error(`registry.get_evaluator(${member}) returned no id_commit`);
    }
    const idCommitHex = bufferToHex(evalView.id_commit);
    if (idCommitHex === rt.keystore.idCommit) {
      memberIndex = i;
    }
    idCommits.push(BigInt(idCommitHex));
  }
  if (memberIndex < 0) {
    throw new Error('own id_commit not found in committee');
  }

  // Recompute the depth-4 Merkle root and cross-check the on-chain root.
  const tree = await buildMerkleTree(idCommits);
  const onChainRoot = bufferToHex(caseView.committee_root);
  if (toFieldBytes(tree.root) !== onChainRoot) {
    rt.log?.(
      `case ${caseId}: committee root mismatch: local ${toFieldBytes(tree.root)} != on-chain ${onChainRoot}; aborting commit`,
    );
    return;
  }

  // Prove the ballot.
  const { proof, publicInputs } = await proveBallot(rt, {
    caseId,
    sk: rt.keystore.skBig,
    vote: rec.vote!,
    salt: BigInt(rec.salt!),
    idCommits,
    memberIndex,
  });
  // IF-3 ballot public inputs: [case_id, committee_root, nullifier, vote_commit].
  assertPublicInputs('ballot', publicInputs, [
    toFieldBytes(caseId),
    onChainRoot,
    rec.nullifier,
    rec.vote_commit!,
  ]);

  // Submit via relayer.
  try {
    const { txHash } = await rt.submit(rt.config.CASE_MANAGER_ID, 'commit_ballot', [
      nativeToScVal(caseId, { type: 'u64' }),
      nativeToScVal(Buffer.from(hexToBytes(rec.nullifier)), { type: 'bytes' }),
      nativeToScVal(Buffer.from(hexToBytes(rec.vote_commit!)), { type: 'bytes' }),
      proofToScVal(proof),
    ]);
    rt.keystore.markCommitted(caseId, txHash ?? undefined);
    await rt.keystore.save();
    rt.log?.(`case ${caseId}: committed (tx ${txHash ?? 'unknown'})`);
  } catch (e) {
    if (matchesContractError(e, ERR_NULLIFIER_USED)) {
      rt.keystore.markCommitted(caseId);
      await rt.keystore.save();
      rt.log?.(`case ${caseId}: already committed (NullifierUsed)`);
      return;
    }
    throw e;
  }
}

async function reveal(
  rt: NodeRuntime,
  caseView: CaseView,
  caseId: bigint,
  currentLedger: number,
): Promise<void> {
  const rec = rt.keystore.getCase(caseId)!;
  if (rec.reveal_at_ledger === undefined) {
    const jitter = randomLedgerJitter(rt.phaseJitterMaxLedgers);
    rt.keystore.setJitter(caseId, 'reveal', currentLedger + jitter);
    await rt.keystore.save();
  }
  if (currentLedger < rec.reveal_at_ledger!) {
    return;
  }

  try {
    const { txHash } = await rt.submit(rt.config.CASE_MANAGER_ID, 'reveal_ballot', [
      nativeToScVal(caseId, { type: 'u64' }),
      nativeToScVal(Buffer.from(hexToBytes(rec.nullifier)), { type: 'bytes' }),
      nativeToScVal(rec.vote!, { type: 'u32' }),
      nativeToScVal(Buffer.from(hexToBytes(rec.salt!)), { type: 'bytes' }),
    ]);
    rt.keystore.markRevealed(caseId, txHash ?? undefined);
    await rt.keystore.save();
    rt.log?.(`case ${caseId}: revealed (tx ${txHash ?? 'unknown'})`);
  } catch (e) {
    if (matchesContractError(e, ERR_NULLIFIER_USED)) {
      rt.keystore.markRevealed(caseId);
      await rt.keystore.save();
      rt.log?.(`case ${caseId}: already revealed (NullifierUsed)`);
      return;
    }
    throw e;
  }
}

async function finalize(rt: NodeRuntime, caseId: bigint): Promise<void> {
  try {
    const { txHash } = await rt.submit(rt.config.CASE_MANAGER_ID, 'finalize', [
      nativeToScVal(caseId, { type: 'u64' }),
    ]);
    rt.keystore.markFinalized(caseId);
    await rt.keystore.save();
    rt.log?.(`case ${caseId}: finalized (tx ${txHash ?? 'unknown'})`);
  } catch (e) {
    if (matchesContractError(e, ERR_WRONG_PHASE)) {
      rt.keystore.markFinalized(caseId);
      await rt.keystore.save();
      rt.log?.(`case ${caseId}: already finalized (WrongPhase)`);
      return;
    }
    throw e;
  }
}

async function claim(
  rt: NodeRuntime,
  caseView: CaseView,
  caseId: bigint,
  currentLedger: number,
): Promise<void> {
  const rec = rt.keystore.getCase(caseId)!;

  // Winner check.
  const winnersNative = (await readContractFn({
    server: rt.server,
    networkPassphrase: rt.config.STELLAR_NETWORK_PASSPHRASE,
    contractId: rt.config.CASE_MANAGER_ID,
    fn: 'get_winners',
    args: [nativeToScVal(caseId, { type: 'u64' })],
  })) as unknown[] | null;
  if (!Array.isArray(winnersNative)) {
    throw new Error('get_winners returned non-array');
  }
  const ownNullifier = (rec.nullifier as string).toLowerCase();
  const isWinner = winnersNative.some(
    (w) =>
      (Buffer.isBuffer(w) || w instanceof Uint8Array) &&
      bufferToHex(w as Buffer).toLowerCase() === ownNullifier,
  );
  if (!isWinner) {
    rt.log?.(`case ${caseId}: not a winner, skipping claim`);
    // Mark claimed so the loser stops checking every cycle.
    rt.keystore.markClaimed(caseId);
    await rt.keystore.save();
    return;
  }

  // Apply claim jitter once.
  if (rec.claim_at_ledger === undefined) {
    const jitter = randomLedgerJitter(rt.phaseJitterMaxLedgers);
    rt.keystore.setJitter(caseId, 'claim', currentLedger + jitter);
    await rt.keystore.save();
  }
  if (currentLedger < rec.claim_at_ledger!) {
    return;
  }

  // The note secret was generated and persisted when the case was first
  // recorded. Never replace it: if an earlier claim landed but its response
  // was lost, the on-chain note commits to THIS secret.
  const noteSecret = BigInt(rec.note_secret);

  // The amount is fixed by the contract's settle() (slashing, rounding) and
  // exposed in CaseView; it is never derived locally.
  const amount = caseView.per_winner_payout;
  if (amount <= 0n) {
    throw new Error(`case ${caseId}: finalized with per_winner_payout ${amount}`);
  }

  const { proof, publicInputs } = await proveClaim(rt, {
    caseId,
    sk: rt.keystore.skBig,
    noteSecret,
    amount,
  });
  // IF-3 claim public inputs: [case_id, nullifier, note_commit, amount].
  if (publicInputs.length !== 4) {
    throw new Error(`claim proof has ${publicInputs.length} public inputs, expected 4`);
  }
  const noteCommit = BigInt(publicInputs[2]!);
  assertPublicInputs('claim', publicInputs, [
    toFieldBytes(caseId),
    rec.nullifier,
    toFieldBytes(noteCommit),
    toFieldBytes(amount),
  ]);

  try {
    const { txHash } = await rt.submit(rt.config.CASE_MANAGER_ID, 'claim', [
      nativeToScVal(caseId, { type: 'u64' }),
      nativeToScVal(Buffer.from(hexToBytes(rec.nullifier)), { type: 'bytes' }),
      nativeToScVal(Buffer.from(hexToBytes(toFieldBytes(noteCommit))), {
        type: 'bytes',
      }),
      proofToScVal(proof),
    ]);
    rt.keystore.markClaimed(caseId, txHash ?? undefined);
    await rt.keystore.save();
    rt.log?.(`case ${caseId}: claimed (tx ${txHash ?? 'unknown'})`);
  } catch (e) {
    if (matchesContractError(e, ERR_ALREADY_CLAIMED)) {
      rt.keystore.markClaimed(caseId);
      await rt.keystore.save();
      rt.log?.(`case ${caseId}: already claimed (AlreadyClaimed)`);
      return;
    }
    throw e;
  }
}

async function proveBallot(
  rt: NodeRuntime,
  input: {
    caseId: bigint;
    sk: bigint;
    vote: 0 | 1;
    salt: bigint;
    idCommits: bigint[];
    memberIndex: number;
  },
): Promise<ProveResponse> {
  return rt.prover.prove({
    circuit: 'ballot',
    input: {
      caseId: input.caseId.toString(),
      sk: input.sk.toString(),
      vote: input.vote,
      salt: input.salt.toString(),
      idCommits: input.idCommits.map((c) => c.toString()),
      memberIndex: input.memberIndex,
    },
  });
}

async function proveClaim(
  rt: NodeRuntime,
  input: {
    caseId: bigint;
    sk: bigint;
    noteSecret: bigint;
    amount: bigint;
  },
): Promise<ProveResponse> {
  return rt.prover.prove({
    circuit: 'claim',
    input: {
      caseId: input.caseId.toString(),
      sk: input.sk.toString(),
      noteSecret: input.noteSecret.toString(),
      amount: input.amount.toString(),
    },
  });
}

/** Refuse to submit a proof whose public inputs are not the ones we expect. */
export function assertPublicInputs(circuit: string, got: readonly Hex[], want: readonly Hex[]): void {
  const norm = (h: Hex): string => h.toLowerCase();
  if (got.length !== want.length || got.some((g, i) => norm(g) !== norm(want[i]!))) {
    throw new Error(`${circuit} proof public inputs do not match the expected values`);
  }
}

export function proofToScVal(proof: SorobanProof): xdr.ScVal {
  return nativeToScVal(
    {
      a: Buffer.from(proof.a.slice(2), 'hex'),
      b: Buffer.from(proof.b.slice(2), 'hex'),
      c: Buffer.from(proof.c.slice(2), 'hex'),
    },
    {
      type: {
        a: ['symbol', 'bytes'],
        b: ['symbol', 'bytes'],
        c: ['symbol', 'bytes'],
      },
    },
  );
}

async function getCase(
  rt: NodeRuntime,
  caseId: bigint,
): Promise<unknown> {
  return readContractFn({
    server: rt.server,
    networkPassphrase: rt.config.STELLAR_NETWORK_PASSPHRASE,
    contractId: rt.config.CASE_MANAGER_ID,
    fn: 'get_case',
    args: [nativeToScVal(caseId, { type: 'u64' })],
  });
}

async function getCurrentLedger(rt: NodeRuntime): Promise<number> {
  const { sequence } = await rt.events.getLatestLedger();
  return sequence;
}

function randomLedgerJitter(maxLedgers: number): number {
  if (maxLedgers <= 0) return 0;
  return Math.floor(Math.random() * (maxLedgers + 1));
}

function matchesContractError(error: unknown, code: string): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes(code);
}
