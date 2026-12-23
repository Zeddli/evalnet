import { mkdirSync, renameSync, statSync, writeFileSync, closeSync, openSync, fsyncSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Attestation } from '@evalnet/attestation';
import type { Envelope } from '@evalnet/evaluator';
import type { JobChain } from './lanes.js';
import type { TransactionSubmission } from './stellar.js';

/**
 * Tiny durable store for gateway-local secrets and reveal jobs.
 *
 * One JSON file in DATA_DIR, written atomically (tmp file + fsync + rename
 * + directory fsync), always with mode 0600: it holds the content key and
 * the seed salts that must never reach IPFS or the client. The gateway is a
 * trusted plaintext participant in phase 1; phase 2 moves encryption to the
 * client so the gateway no longer sees plaintext content or content keys.
 */

export interface CaseRecord {
  /** Decimal string (IF-0: u64 in JSON as decimal string). */
  case_id: string;
  job_id: string;
  tier: string;
  spec_hash: string;
  deliverable_hash: string;
  ciphertext_cid: string;
  envelope_cid?: string;
  /** Latest pinned IF-4 envelope, including all committee wraps issued so far. */
  envelope?: Envelope;
  /** Content key + nonce: LOCAL ONLY (never pinned). */
  content_key_hex: string;
  /** Hex without 0x (24-byte secretbox nonce). */
  content_nonce_hex: string;
  /** Hex without 0x. Absent when the parties of a Stellar escrow job hold the salts. */
  gateway_salt_hex?: string;
  /** Present only when the gateway generated the buyer salt on the buyer's behalf (IF-2 Web2). */
  buyer_salt_hex?: string;
  opened_ledger: number;
  /** open_case transaction; absent when the gateway did not open the case. */
  tx_hash?: string;
  created_at: number;
  /** CaseManager the case was opened on; absent in records of older versions. */
  contract?: string;
  callback_url?: string;
  /** Last phase seen on-chain (IF-0 name). */
  phase?: string;
  /** Final states of the verdict service; absent while the case is followed. */
  verdict_state?: 'attested' | 'cancelled' | 'refused';
  verdict_error?: string;
  attestation?: Attestation;
  webhook?: WebhookState;
  /** Settlement of the escrow job this case evaluates. */
  settlement?: SettlementState;
  /** The seller's money on its way to another chain, once the job is settled. */
  payout?: PayoutState;
}

export interface PayoutState {
  state: 'pending' | 'burned' | 'delivered' | 'failed';
  /** The seller's chain. */
  chain: JobChain;
  /** The escrow's chain; absent in records made when it was always Base. */
  from?: JobChain;
  /** What holds the money until it is burned: a seller account on Base, else the job's id. */
  account: string;
  attempts: number;
  /** Unix ms of the next attempt. */
  next_at: number;
  burn_tx?: string;
  /** Unix ms. */
  burned_at?: number;
  mint_tx?: string;
  /** Stellar mints: the unix second after which `mint_tx` can no longer land. */
  mint_max_time?: number;
}

export interface SettlementState {
  state: 'pending' | 'settled' | 'failed';
  attempts: number;
  /** Unix ms of the next attempt. */
  next_at: number;
  tx_hash?: string;
}

export interface WebhookState {
  state: 'pending' | 'delivered' | 'failed';
  attempts: number;
  /** Unix ms of the next attempt. */
  next_at: number;
}

export type RevealStatus = 'pending' | 'done' | 'failed' | 'deadline_passed';

/**
 * Paid request whose case is not (yet) open on-chain (audit fix: settle
 * BEFORE side effects). Created right after a successful x402 settlement
 * and before any pin/open_case attempt, so a paid request can never be
 * dropped silently. Retries re-attempt the pipeline; idempotent by
 * `request_id` (= job_ref.job_id or a gateway UUID).
 */
export interface PendingOpenRecord {
  request_id: string;
  /** x402 payer from the settlement (if the facilitator reported one). */
  payer?: string;
  /** Settled amount in base units (tier fee). */
  amount: string;
  /** Settlement tx hash (facilitator), if reported. */
  transaction?: string;
  /** job_ref.chain code (IF-0); absent = web2. */
  chain?: number;
  /** job_ref.contract on open_case: our origin, or the job's contract on another chain. */
  origin: string;
  /** job_ref.job_id used (or generated) for this request. */
  job_id: string;
  tier: string;
  spec_hash: string;
  deliverable_hash: string;
  /** Sealed ciphertext (base64) so retries re-pin without the request body. */
  sealed_ciphertext_b64: string;
  /** IF-4 envelope JSON minus ciphertext_cid (set after the first pin). */
  envelope: Envelope;
  /** Local secrets for the eventual CaseRecord. */
  content_key_hex: string;
  content_nonce_hex: string;
  gateway_salt_hex: string;
  buyer_salt_hex?: string;
  buyer_seed_commit_hex: string;
  gateway_seed_commit_hex: string;
  /** Pin results, kept across retries to avoid duplicate pins. */
  ciphertext_cid?: string;
  envelope_cid?: string;
  status: 'paid_unopened' | 'submitted' | 'opened';
  attempts: number;
  last_error?: string;
  /** Set atomically before send; used to recover after a lost RPC response. */
  signed_tx_hash?: string;
  max_time?: number;
  case_id?: string;
  tx_hash?: string;
  callback_url?: string;
  created_at: number;
  updated_at: number;
}

export interface RevealJob {
  case_id: string;
  /** Seeds still to reveal: party 1 (buyer) if we hold the salt, party 2 (gateway) always. */
  buyer_salt_hex?: string;
  gateway_salt_hex: string;
  /** Reveal only once this ledger is reached (≥ 1 ledger after open). */
  not_before_ledger: number;
  attempts: number;
  /** Which parties still need a reveal. */
  pending_buyer: boolean;
  pending_gateway: boolean;
  /** Per-party signed submissions, persisted before send for crash recovery. */
  buyer_submission?: TransactionSubmission;
  gateway_submission?: TransactionSubmission;
  status: RevealStatus;
  last_error?: string;
}

interface StoreShape {
  version: 1;
  cases: Record<string, CaseRecord>;
  reveals: Record<string, RevealJob>;
  paid_unopened: Record<string, PendingOpenRecord>;
  /** Inclusive ledger position for the selected-event envelope watcher. */
  envelope_start_ledger?: number;
}

const EMPTY: StoreShape = { version: 1, cases: {}, reveals: {}, paid_unopened: {} };

/** Ids come from clients: never resolve one to an inherited property. */
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

export class JsonStore {
  private readonly file: string;
  private data: StoreShape = structuredClone(EMPTY);

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'gateway-store.json');
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      this.data = structuredClone(EMPTY);
      return;
    }
    const parsed = JSON.parse(raw) as StoreShape;
    if (parsed.version !== 1) throw new Error(`unknown store version in ${this.file}`);
    // Stores written before the paid-unopened lane have no paid_unopened map.
    parsed.paid_unopened ??= {};
    this.data = parsed;
  }

  /** Atomic write: tmp file (0600) → fsync → rename → fsync dir. */
  private persist(): void {
    const json = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, json, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
    const dirFd = openSync(dirname(this.file), 'r');
    try {
      fsyncSync(dirFd);
    } catch {
      /* some filesystems refuse fsync on directories read-only — durability is best-effort there */
    } finally {
      closeSync(dirFd);
    }
    // Never leave the store readable by group/other.
    try {
      const st = statSync(this.file);
      if (st.mode & 0o077) throw new Error(`store file ${this.file} has loose permissions`);
    } catch {
      /* stat failure here is non-fatal */
    }
  }

  getCase(caseId: string): CaseRecord | undefined {
    return own(this.data.cases, caseId);
  }

  /** Merge fields into the stored case, whatever changed since it was read. */
  patchCase(caseId: string, patch: Partial<CaseRecord>): void {
    const rec = this.getCase(caseId);
    if (rec === undefined) throw new Error(`case ${caseId} is not stored`);
    this.putCase({ ...rec, ...patch });
  }

  /** Cases on `contract` whose verdict is still to come. */
  listOpenCases(contract: string): CaseRecord[] {
    return Object.values(this.data.cases).filter(
      (c) => c.contract === contract && c.verdict_state === undefined,
    );
  }

  listDueSettlements(nowMs: number): CaseRecord[] {
    return Object.values(this.data.cases).filter(
      (c) => c.settlement?.state === 'pending' && c.settlement.next_at <= nowMs,
    );
  }

  listDuePayouts(nowMs: number): CaseRecord[] {
    return Object.values(this.data.cases).filter(
      (c) => (c.payout?.state === 'pending' || c.payout?.state === 'burned') && c.payout.next_at <= nowMs,
    );
  }

  listDueWebhooks(nowMs: number): CaseRecord[] {
    return Object.values(this.data.cases).filter(
      (c) => c.webhook?.state === 'pending' && c.webhook.next_at <= nowMs,
    );
  }

  putCase(rec: CaseRecord): void {
    this.data.cases[rec.case_id] = rec;
    this.persist();
  }

  getEnvelopeStartLedger(): number | undefined {
    return this.data.envelope_start_ledger;
  }

  setEnvelopeStartLedger(ledger: number): void {
    this.data.envelope_start_ledger = ledger;
    this.persist();
  }

  getReveal(caseId: string): RevealJob | undefined {
    return own(this.data.reveals, caseId);
  }

  getPendingOpen(requestId: string): PendingOpenRecord | undefined {
    return own(this.data.paid_unopened, requestId);
  }

  putPendingOpen(rec: PendingOpenRecord): void {
    this.data.paid_unopened[rec.request_id] = rec;
    this.persist();
  }

  listPendingOpens(): PendingOpenRecord[] {
    return Object.values(this.data.paid_unopened).filter((r) => r.status !== 'opened');
  }

  putReveal(job: RevealJob): void {
    this.data.reveals[job.case_id] = job;
    this.persist();
  }

  listPendingReveals(): RevealJob[] {
    return Object.values(this.data.reveals).filter((j) => j.status === 'pending');
  }

  /** Test/ops helper: raw file mode check. */
  fileMode(): number {
    return statSync(this.file).mode & 0o777;
  }
}
