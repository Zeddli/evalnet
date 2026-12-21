/**
 * Evaluator node keystore (docs/build-plan.md T4-H2a).
 *
 * A single JSON file at NODE_KEYSTORE holding every secret the node needs to
 * survive restarts: the zk identity sk (random < r, generated once, the only
 * irreversible secret — losing it loses claims), the X25519 keypair used to
 * unwrap IF-4 envelopes, and per-case records (bond status, ballot secrets).
 *
 * File discipline: created with mode 0600; loading refuses a file that is
 * group/other readable; writes are atomic (temp file + fsync + rename).
 *
 * Logging discipline: secrets are never logged. redact() scrubs every known
 * secret from a message before it reaches any sink, and keystoreSecrets()
 * collects what has to be scrubbed (plus the operator NODE_SECRET from the
 * environment, added by the caller).
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import { poseidon, toFieldBytes } from '@evalnet/zk';
import { z } from 'zod';
import { bytesToHex, hexToBytes, randomFr, type Hex } from './bytes.js';

// --- data model ---

export type CaseStatus =
  /** selected event recorded, bond not yet posted */
  | 'selected'
  /** bond posted on-chain */
  | 'bonded'
  /** vote (and salt/vote_commit) stored; H2b proves and submits it */
  | 'judged'
  /** ballot commit submitted via the relayer */
  | 'committed'
  /** ballot reveal submitted via the relayer */
  | 'revealed'
  /** case finalized on-chain */
  | 'finalized'
  /** claim submitted (winner) or skipped (loser) */
  | 'claimed'
  /** a replacement draw dropped this operator from the committee */
  | 'replaced_out';

export interface CaseRecord {
  status: CaseStatus;
  /** Members of the currently valid draw, in selection order. */
  members: string[];
  committee_root: Hex;
  nullifier: Hex;
  note_secret: Hex;
  vote?: 0 | 1;
  salt?: Hex;
  vote_commit?: Hex;
  /** Relayer tx hashes for post-bond phases. */
  commit_tx?: string;
  reveal_tx?: string;
  claim_tx?: string;
  /** Target ledgers for commit/reveal/claim jitter; 0 = no jitter pending. */
  commit_at_ledger?: number;
  reveal_at_ledger?: number;
  claim_at_ledger?: number;
}

export interface KeystoreData {
  v: 1;
  /** zk identity secret key, < r (IF-3: id_commit = Poseidon(sk)). */
  sk: Hex;
  id_commit: Hex;
  x25519: { pk: Hex; sk: Hex };
  /** Watcher position: last fully processed ledger. */
  start_ledger?: number;
  /** case_id (decimal string) -> record. */
  cases: Record<string, CaseRecord>;
}

const HEX32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

const caseRecordSchema = z.object({
  status: z.enum([
    'selected',
    'bonded',
    'judged',
    'committed',
    'revealed',
    'finalized',
    'claimed',
    'replaced_out',
  ]),
  members: z.array(z.string().regex(/^G[A-Z2-7]{55}$/)),
  committee_root: HEX32,
  nullifier: HEX32,
  note_secret: HEX32,
  vote: z.union([z.literal(0), z.literal(1)]).optional(),
  salt: HEX32.optional(),
  vote_commit: HEX32.optional(),
  commit_tx: z.string().optional(),
  reveal_tx: z.string().optional(),
  claim_tx: z.string().optional(),
  commit_at_ledger: z.number().int().nonnegative().optional(),
  reveal_at_ledger: z.number().int().nonnegative().optional(),
  claim_at_ledger: z.number().int().nonnegative().optional(),
});

const keystoreSchema = z.object({
  v: z.literal(1),
  sk: HEX32,
  id_commit: HEX32,
  x25519: z.object({ pk: HEX32, sk: HEX32 }).strict(),
  start_ledger: z.number().int().nonnegative().optional(),
  cases: z.record(z.string(), caseRecordSchema),
});

// --- errors ---

export class KeystoreError extends Error {}

// --- redaction ---

/**
 * Replace every occurrence of every secret with "[redacted]". Used on any
 * log/error text that could have absorbed a secret (keystore contents,
 * NODE_SECRET, ballot salts).
 */
export function redact(message: string, secrets: Iterable<string>): string {
  let out = message;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** Every secret value stored in this keystore (never logged verbatim). */
export function keystoreSecrets(ks: KeystoreData): string[] {
  const out: string[] = [ks.sk, ks.x25519.sk];
  for (const rec of Object.values(ks.cases)) {
    if (rec.note_secret) out.push(rec.note_secret);
    if (rec.salt) out.push(rec.salt);
  }
  return out;
}

// --- keystore ---

export class Keystore {
  private constructor(
    readonly path: string,
    private data: KeystoreData,
  ) {}

  /** Raw snapshot (callers must not mutate or log it unredacted). */
  snapshot(): KeystoreData {
    return this.data;
  }

  get idCommit(): Hex {
    return this.data.id_commit;
  }

  get x25519Pk(): Hex {
    return this.data.x25519.pk;
  }

  get x25519SkHex(): Hex {
    return this.data.x25519.sk;
  }

  get x25519SkBytes(): Uint8Array {
    return hexToBytes(this.data.x25519.sk);
  }

  get skBig(): bigint {
    return BigInt(this.data.sk);
  }

  get startLedger(): number | undefined {
    return this.data.start_ledger;
  }

  getCase(caseId: bigint | string): CaseRecord | undefined {
    return this.data.cases[caseId.toString()];
  }

  /**
   * Load an existing keystore, refusing group/other-readable files, or
   * create a fresh one (zk sk + id_commit + X25519 keypair) with mode 0600.
   */
  static async loadOrCreate(path: string): Promise<Keystore> {
    let stat;
    try {
      stat = await fs.stat(path);
    } catch {
      const ks = await Keystore.fresh(path);
      await ks.save();
      return ks;
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new KeystoreError(
        `keystore ${path} is group/other readable (mode ${(stat.mode & 0o777).toString(8)}); refusing to start, chmod 0600 it first`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(path, 'utf8'));
    } catch (e) {
      throw new KeystoreError(`keystore ${path} is not valid JSON: ${(e as Error).message}`);
    }
    const parsed = keystoreSchema.safeParse(raw);
    if (!parsed.success) {
      throw new KeystoreError(
        `keystore ${path} failed validation: ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      );
    }
    return new Keystore(path, parsed.data);
  }

  /** Generate fresh identity secrets (not written until save()). */
  private static async fresh(path: string): Promise<Keystore> {
    const sk = randomFr();
    const x25519 = nacl.box.keyPair();
    const data: KeystoreData = {
      v: 1,
      sk: toFieldBytes(sk),
      id_commit: toFieldBytes(await poseidon([sk])),
      x25519: { pk: bytesToHex(x25519.publicKey), sk: bytesToHex(x25519.secretKey) },
      cases: {},
    };
    return new Keystore(path, data);
  }

  /**
   * Atomically persist: write a temp file in the same directory with mode
   * 0600, fsync, rename over the target. On crash either the old or the new
   * full state survives, never a partial file.
   */
  async save(): Promise<void> {
    const tmp = join(
      dirname(this.path),
      `${basename(this.path)}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
    );
    const fh = await fs.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(this.data, null, 2) + '\n', { encoding: 'utf8' });
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, this.path);
    await fs.chmod(this.path, 0o600);
  }

  setStartLedger(ledger: number): void {
    this.data.start_ledger = ledger;
  }

  /**
   * Record a ("case","selected") event, idempotently. `operator` is this
   * node's G… address (from NODE_SECRET). Returns:
   * - `created`: this was the first time we saw this case;
   * - `replaced`: a replacement draw changed members/committee_root
   *   (bond refusers are replaced by continuing the same draw sequence).
   *
   * Status handling on replacement: a fresh draw that still includes this
   * operator leaves the record at "selected" (bond must be (re)posted);
   * a draw that drops this operator marks "replaced_out" unless we are
   * already "bonded"/"judged" (bonded members are never replaced on-chain,
   * so that state is kept and the mismatch is visible for audit).
   */
  async upsertSelected(
    caseId: bigint | string,
    members: string[],
    committeeRoot: Hex,
    operator: string,
  ): Promise<{ created: boolean; replaced: boolean; record: CaseRecord }> {
    const id = caseId.toString();
    const existing = this.data.cases[id];

    if (existing && existing.committee_root === committeeRoot) {
      // Idempotent re-emission of the same draw (e.g. replay from a ledger
      // range overlap): nothing to change, keep status/vote secrets.
      return { created: false, replaced: false, record: existing };
    }

    const replaced = existing !== undefined;
    const nullifierBig = await poseidon([this.skBig, BigInt(id)]);
    const wasMember = existing?.members.includes(operator) ?? false;
    const isMember = members.includes(operator);
    const record: CaseRecord = {
      status: 'selected',
      members,
      committee_root: committeeRoot,
      nullifier: toFieldBytes(nullifierBig),
      note_secret: toFieldBytes(randomFr()),
    };
    if (replaced) {
      if (!isMember) {
        if (
          existing!.status === 'bonded' ||
          existing!.status === 'judged' ||
          existing!.status === 'committed' ||
          existing!.status === 'revealed' ||
          existing!.status === 'finalized' ||
          existing!.status === 'claimed'
        ) {
          // Keep the on-chain-true state (bonded members are never replaced
          // on-chain, and phases after bonding are already on-chain); only
          // the member view is stale.
          record.status = existing!.status;
          this.copyVoteSecrets(existing!, record);
          this.copyPhaseSecrets(existing!, record);
        } else if (wasMember) {
          // A replacement draw dropped this operator from the committee.
          record.status = 'replaced_out';
        }
        // A case we were never a member of stays at 'selected' (recorded
        // for audit; the watcher never bonds it).
      } else if (
        existing!.status === 'bonded' ||
        existing!.status === 'judged' ||
        existing!.status === 'committed' ||
        existing!.status === 'revealed' ||
        existing!.status === 'finalized' ||
        existing!.status === 'claimed'
      ) {
        // Still a member after a re-draw and already past selected: keep
        // the reached state so we don't try to re-bond or re-judge.
        record.status = existing!.status;
        this.copyVoteSecrets(existing!, record);
        this.copyPhaseSecrets(existing!, record);
      }
    }
    this.data.cases[id] = record;
    return { created: !replaced, replaced, record };
  }

  private copyVoteSecrets(from: CaseRecord, to: CaseRecord): void {
    to.vote = from.vote;
    to.salt = from.salt;
    to.vote_commit = from.vote_commit;
  }

  private copyPhaseSecrets(from: CaseRecord, to: CaseRecord): void {
    to.note_secret = from.note_secret;
    to.commit_tx = from.commit_tx;
    to.reveal_tx = from.reveal_tx;
    to.claim_tx = from.claim_tx;
    to.commit_at_ledger = from.commit_at_ledger;
    to.reveal_at_ledger = from.reveal_at_ledger;
    to.claim_at_ledger = from.claim_at_ledger;
  }

  /** Record a posted bond. Only valid from "selected". */
  markBonded(caseId: bigint | string): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'selected') {
      throw new KeystoreError(`case ${caseId}: cannot mark bonded from status ${rec.status}`);
    }
    rec.status = 'bonded';
    return rec;
  }

  /**
   * Store the judged vote with a fresh salt (IF-3: vote_commit =
   * Poseidon(vote, salt, nullifier)). This is the H2a endpoint; H2b reads
   * the record to build the ballot witness and submit.
   */
  async setVote(caseId: bigint | string, vote: 0 | 1): Promise<CaseRecord> {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'bonded') {
      throw new KeystoreError(`case ${caseId}: cannot judge from status ${rec.status}`);
    }
    const salt = randomFr();
    const voteCommit = await poseidon([BigInt(vote), salt, BigInt(rec.nullifier)]);
    rec.vote = vote;
    rec.salt = toFieldBytes(salt);
    rec.vote_commit = toFieldBytes(voteCommit);
    rec.status = 'judged';
    return rec;
  }

  /** Set a target ledger for commit/reveal/claim jitter. */
  setJitter(
    caseId: bigint | string,
    phase: 'commit' | 'reveal' | 'claim',
    targetLedger: number,
  ): void {
    const rec = this.mustGet(caseId);
    if (phase === 'commit') rec.commit_at_ledger = targetLedger;
    if (phase === 'reveal') rec.reveal_at_ledger = targetLedger;
    if (phase === 'claim') rec.claim_at_ledger = targetLedger;
  }

  /** Record a submitted ballot commit. */
  markCommitted(caseId: bigint | string, txHash?: string): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'judged') {
      throw new KeystoreError(`case ${caseId}: cannot commit from status ${rec.status}`);
    }
    rec.status = 'committed';
    rec.commit_tx = txHash;
    rec.commit_at_ledger = undefined;
    return rec;
  }

  /** Record a submitted ballot reveal. */
  markRevealed(caseId: bigint | string, txHash?: string): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'committed') {
      throw new KeystoreError(`case ${caseId}: cannot reveal from status ${rec.status}`);
    }
    rec.status = 'revealed';
    rec.reveal_tx = txHash;
    rec.reveal_at_ledger = undefined;
    return rec;
  }

  /** Record that the case was finalized on-chain. */
  markFinalized(caseId: bigint | string): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'revealed') {
      throw new KeystoreError(`case ${caseId}: cannot finalize from status ${rec.status}`);
    }
    rec.status = 'finalized';
    return rec;
  }

  /**
   * Overwrite the note secret before claiming. The claim proof binds the
   * payout to this secret; persisting it before submission is restart-safe.
   */
  setClaimSecret(caseId: bigint | string, noteSecretHex: Hex): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'finalized') {
      throw new KeystoreError(
        `case ${caseId}: cannot set claim secret from status ${rec.status}`,
      );
    }
    rec.note_secret = noteSecretHex;
    return rec;
  }

  /** Record a submitted claim (or that a loser explicitly stopped). */
  markClaimed(caseId: bigint | string, txHash?: string): CaseRecord {
    const rec = this.mustGet(caseId);
    if (rec.status !== 'finalized') {
      throw new KeystoreError(`case ${caseId}: cannot claim from status ${rec.status}`);
    }
    rec.status = 'claimed';
    rec.claim_tx = txHash;
    rec.claim_at_ledger = undefined;
    return rec;
  }

  private mustGet(caseId: bigint | string): CaseRecord {
    const rec = this.data.cases[caseId.toString()];
    if (!rec) throw new KeystoreError(`case ${caseId} is not recorded`);
    return rec;
  }
}
