import type { JsonStore, RevealJob } from './store.js';
import type { CaseSubmitter } from './stellar.js';

/**
 * Persisted reveal scheduler (IF-2 "Who holds each salt", Web2 row).
 *
 * After `open_case` the scheduler waits ≥ 1 ledger and then reveals both
 * salts the gateway holds:
 *  - party 1 (buyer): only when the gateway generated the buyer salt on the
 *    buyer's behalf (IF-2: "otherwise the gateway generates it");
 *  - party 2 (gateway): always.
 *
 * Jobs live in the JSON store, so a restart resumes where it left off.
 * Reveal failures are retried with backoff until the seed deadline logic
 * on-chain makes them pointless (the contract returns DeadlinePassed and
 * cancels the case); the job is then marked accordingly.
 */

const PARTY_BUYER = 1;
const PARTY_GATEWAY = 2;

export interface SchedulerOptions {
  pollMs?: number;
  /** Ledgers to wait after opening before the first reveal attempt. */
  waitLedgers?: number;
  /** Max attempts per party before marking the job failed. */
  maxAttempts?: number;
  /** Backoff growth between failed attempts, in ledgers. */
  backoffLedgers?: number;
}

export class RevealScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private stopped = false;

  constructor(
    private readonly submitter: CaseSubmitter,
    private readonly store: JsonStore,
    private readonly opts: SchedulerOptions = {},
  ) {}

  /** Queue reveals for a freshly opened case. Buyer salt only if gateway-generated. */
  schedule(job: Omit<RevealJob, 'attempts' | 'pending_buyer' | 'pending_gateway' | 'status'> & {
    buyer_salt_hex?: string;
  }): RevealJob {
    const full: RevealJob = {
      ...job,
      attempts: 0,
      pending_buyer: job.buyer_salt_hex !== undefined,
      pending_gateway: true,
      status: 'pending',
    };
    this.store.putReveal(full);
    return full;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs ?? 2000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const jobs = this.store.listPendingReveals();
      if (jobs.length === 0) return;
      let ledger: number | undefined;
      for (const job of jobs) {
        try {
          ledger = ledger ?? (await this.submitter.getLatestLedger());
        } catch (err) {
          job.last_error = `ledger fetch failed: ${(err as Error).message}`;
          this.store.putReveal(job);
          return;
        }
        await this.processJob(job, ledger);
      }
    } finally {
      this.running = false;
    }
  }

  /** Recover a persisted submission before considering a fresh reveal tx. */
  private async revealParty(job: RevealJob, party: number, salt: Uint8Array): Promise<void> {
    const submissionKey = party === PARTY_BUYER ? 'buyer_submission' : 'gateway_submission';
    const pendingKey = party === PARTY_BUYER ? 'pending_buyer' : 'pending_gateway';
    const complete = (): void => {
      job[submissionKey] = undefined;
      job[pendingKey] = false;
      if (party === PARTY_BUYER) job.buyer_salt_hex = undefined;
    };

    const previous = job[submissionKey];
    if (previous !== undefined) {
      const found = await this.submitter.lookupTransaction(previous.signed_tx_hash);
      if (found.status === 'SUCCESS') {
        complete();
        return;
      }
      if (
        found.status === 'NOT_FOUND' &&
        Math.floor(Date.now() / 1000) <= previous.max_time + 30
      ) {
        return;
      }
      // FAILED, or NOT_FOUND after TimeBounds plus ledger-close slack: the
      // old transaction cannot land, so this party is safe to rebuild.
      job[submissionKey] = undefined;
    }

    await this.submitter.revealSeed(job.case_id, party, salt, (submission) => {
      job[submissionKey] = submission;
      job.last_error = undefined;
      this.store.putReveal(job);
    });
    complete();
  }

  private async processJob(job: RevealJob, currentLedger: number): Promise<void> {
    const notBefore = job.not_before_ledger;
    if (currentLedger < notBefore) return;
    if (job.attempts >= (this.opts.maxAttempts ?? 20)) {
      job.status = 'failed';
      job.last_error = `gave up after ${job.attempts} attempts`;
      this.store.putReveal(job);
      return;
    }

    let attempted = false;
    let lastError: string | undefined;
    try {
      if (job.pending_buyer && job.buyer_salt_hex !== undefined) {
        attempted = true;
        await this.revealParty(job, PARTY_BUYER, Buffer.from(job.buyer_salt_hex, 'hex'));
      }
      if (job.pending_gateway) {
        attempted = true;
        await this.revealParty(job, PARTY_GATEWAY, Buffer.from(job.gateway_salt_hex, 'hex'));
      }
    } catch (err) {
      const msg = (err as Error).message;
      lastError = msg;
      // The seed deadline (+24 ledgers) is enforced on-chain; once passed the
      // case is cancelled and further attempts are pointless.
      if (/DeadlinePassed|Deadline deadline|passed/.test(msg)) {
        job.status = 'deadline_passed';
        job.last_error = msg;
        this.store.putReveal(job);
        return;
      }
    }

    if (!job.pending_buyer && !job.pending_gateway) {
      job.status = 'done';
      job.last_error = undefined;
    } else if (attempted) {
      job.attempts += 1;
      job.not_before_ledger = Math.max(job.not_before_ledger, currentLedger + (this.opts.backoffLedgers ?? 4));
      job.last_error = lastError;
    }
    this.store.putReveal(job);
  }
}
