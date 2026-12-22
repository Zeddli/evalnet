/**
 * Envelope watcher (T5-H2a, IF-4 + IF-2 ("case","selected")): for every case
 * this gateway opened, wrap the stored content key to each selected
 * committee member's registry `x25519_pk`, pin the full envelope, and update
 * the case record so `GET /v1/cases/:case_id/envelope` serves it.
 *
 * Reuses the evaluator's event decoder (`decodeSelectedEvents`,
 * `selectedEventFilter`, `EventsRpc`) and the single envelope module
 * (`wrapKey`, `buildEnvelope`) from @evalnet/evaluator. The start ledger is
 * persisted in the JSON store; restarts resume from the last processed
 * ledger. Re-emitted "selected" events (bond-refuser replacement draws) are
 * handled additively: a wrap is added only for members that do not already
 * have one — members removed for not bonding keep their wrap (the content
 * key is unchanged, so the stale wrap still decrypts; documented in IF-4).
 *
 * Content key at rest: the gateway store holds the plaintext content key
 * (mode 0600). The gateway is a trusted plaintext participant in phase 1;
 * phase 2 moves encryption to the client so the gateway no longer sees
 * plaintext content or content keys.
 */
import { Address, rpc } from '@stellar/stellar-sdk';
import {
  buildEnvelope,
  bytesToHex,
  decodeSelectedEvents,
  readContractFn,
  selectedEventFilter,
  wrapKey,
  type Envelope,
  type EventsRpc,
  type Hex,
  type WrappedKey,
} from '@evalnet/evaluator';
import type { CaseRecord, JsonStore } from './store.js';
import { pinJson } from './pinata.js';

/**
 * Build the full IF-4 envelope for a case by wrapping its stored content key
 * for every committee member that does not already have a wrap. Existing
 * wraps (including ones for members no longer selected) are preserved: the
 * content key never changes, so a stale wrap still decrypts.
 *
 * Pure + synchronous: no RPC, no pinning. Unit-testable directly.
 */
export function wrapEnvelopeForCase(
  rec: CaseRecord,
  memberPks: Record<string, Hex>,
): { envelope: Envelope; added: string[] } {
  const contentKey = new Uint8Array(Buffer.from(rec.content_key_hex, 'hex'));
  const existing: Record<string, WrappedKey> = rec.envelope?.content_key_wrapped ?? {};
  const wrapped: Record<string, WrappedKey> = { ...existing };
  const added: string[] = [];
  for (const [addr, pkHex] of Object.entries(memberPks)) {
    if (wrapped[addr] === undefined) {
      wrapped[addr] = wrapKey(contentKey, pkHex);
      added.push(addr);
    }
  }
  const envelope = buildEnvelope(
    {
      contentNonce: new Uint8Array(Buffer.from(rec.content_nonce_hex, 'hex')),
      spec_hash: rec.spec_hash,
      deliverable_hash: rec.deliverable_hash,
    },
    rec.ciphertext_cid,
    wrapped,
  );
  return { envelope, added };
}

/** Minimal registry read surface the watcher needs. */
export interface RegistryReader {
  /** IF-2 `get_evaluator(operator)` → the operator's x25519_pk (32 bytes). */
  getEvaluator(operator: string): Promise<{ x25519_pk: Uint8Array }>;
}

/**
 * Production registry reader: a read-only `simulateTransaction` call to
 * EvaluatorRegistry.get_evaluator. `scValToNative` maps `BytesN<32>` to a
 * Node Buffer (a Uint8Array subclass); we copy it into a plain Uint8Array.
 */
export class StellarRegistryReader implements RegistryReader {
  constructor(
    private readonly server: Pick<rpc.Server, 'simulateTransaction'>,
    private readonly passphrase: string,
    private readonly registryId: string,
  ) {}

  async getEvaluator(operator: string): Promise<{ x25519_pk: Uint8Array }> {
    const v = await readContractFn({
      server: this.server,
      networkPassphrase: this.passphrase,
      contractId: this.registryId,
      fn: 'get_evaluator',
      args: [new Address(operator).toScVal()],
    });
    const pk = (v as { x25519_pk?: Uint8Array } | null)?.x25519_pk;
    if (!(pk instanceof Uint8Array) || pk.length !== 32) {
      throw new Error(`registry get_evaluator(${operator}) returned invalid x25519_pk`);
    }
    return { x25519_pk: new Uint8Array(pk) };
  }
}

export interface EnvelopeWatcherDeps {
  events: EventsRpc;
  registry: RegistryReader;
  store: JsonStore;
  caseManagerId: string;
  pinataJwt: string;
  /** Injectable for unit tests; default = Pinata v3 upload. */
  pinJsonFn?: typeof pinJson;
  log?: (msg: string) => void;
  limit?: number;
}

export interface EnvelopePollResult {
  /** Case ids whose envelope was (re)pinned this cycle (new wraps added). */
  wrapped: string[];
  /** Cases seen but unchanged (already wrapped for exactly these members). */
  skipped: string[];
  latestLedger: number;
}

/**
 * One poll cycle. Returns the case ids that got new wraps (and were
 * re-pinned) and those skipped because their wrapped member set was already
 * complete. Cases not opened by this gateway are ignored (the event is for a
 * different gateway's case). The start ledger advances to latestLedger
 * regardless; range queries are start-inclusive, so an event on
 * latestLedger itself may replay next cycle — `wrapEnvelopeForCase` is
 * idempotent for exactly that reason.
 */
export async function pollEnvelopeWatch(deps: EnvelopeWatcherDeps): Promise<EnvelopePollResult> {
  const { events, store } = deps;

  // First run: start from the chain tip, not from history (events are only
  // retained for a few days; cases opened earlier already have their
  // envelope served from the open_case pin).
  const startLedger = store.getEnvelopeStartLedger();
  if (startLedger === undefined) {
    const { sequence } = await events.getLatestLedger();
    store.setEnvelopeStartLedger(sequence);
    deps.log?.(`envelope watcher: starting from ledger ${sequence}`);
    return { wrapped: [], skipped: [], latestLedger: sequence };
  }

  const page = await events.getEvents({
    filters: [selectedEventFilter(deps.caseManagerId)],
    startLedger,
    limit: deps.limit ?? 100,
  });

  const wrapped: string[] = [];
  const skipped: string[] = [];
  for (const sel of decodeSelectedEvents(page, deps.caseManagerId)) {
    const caseId = sel.caseId.toString();
    const rec = store.getCase(caseId);
    if (rec === undefined) continue; // not opened by this gateway

    const memberPks: Record<string, Hex> = {};
    for (const m of sel.members) {
      const { x25519_pk } = await deps.registry.getEvaluator(m);
      memberPks[m] = bytesToHex(x25519_pk);
    }

    const { envelope, added } = wrapEnvelopeForCase(rec, memberPks);
    if (added.length === 0) {
      skipped.push(caseId);
      continue;
    }
    const cid = await (deps.pinJsonFn ?? pinJson)(deps.pinataJwt, 'envelope.json', envelope);
    store.patchCase(caseId, { envelope, envelope_cid: cid });
    wrapped.push(caseId);
  }

  store.setEnvelopeStartLedger(page.latestLedger);
  return { wrapped, skipped, latestLedger: page.latestLedger };
}

/**
 * Continuous watch loop with exponential backoff on RPC errors (mirrors the
 * evaluator node's watcher). Retention errors jump the position to the tip.
 */
export async function runEnvelopeWatchLoop(
  deps: EnvelopeWatcherDeps,
  opts: { pollMs: number; maxPollMs?: number; signal?: AbortSignal },
): Promise<void> {
  const maxPollMs = opts.maxPollMs ?? 5 * 60_000;
  let backoff = opts.pollMs;
  for (;;) {
    if (opts.signal?.aborted) return;
    try {
      await pollEnvelopeWatch(deps);
      backoff = opts.pollMs;
      await new Promise<void>((r) => setTimeout(r, opts.pollMs));
    } catch (e) {
      deps.log?.(`envelope watcher poll failed: ${(e as Error).message}`);
      if (/oldest|retention|range/i.test((e as Error).message)) {
        try {
          const { sequence } = await deps.events.getLatestLedger();
          deps.store.setEnvelopeStartLedger(sequence);
          deps.log?.(`envelope watcher: position out of retention, jumped to ${sequence}`);
        } catch {
          /* fall through to backoff */
        }
      }
      await new Promise<void>((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, maxPollMs);
    }
  }
}

/** Lifecycle wrapper mirroring RevealScheduler (start/stop) for the server entry. */
export class EnvelopeWatcher {
  private readonly ac = new AbortController();
  private promise: Promise<void> | undefined;

  constructor(
    private readonly deps: EnvelopeWatcherDeps,
    private readonly opts: { pollMs: number; maxPollMs?: number },
  ) {}

  start(): void {
    if (this.promise !== undefined) return;
    this.promise = runEnvelopeWatchLoop(this.deps, {
      ...this.opts,
      signal: this.ac.signal,
    }).catch((e: unknown) => {
      // The loop catches its own errors; reaching here means the abort
      // threw mid-await — expected on shutdown.
      if (!this.ac.signal.aborted) {
        this.deps.log?.(`envelope watcher stopped unexpectedly: ${(e as Error).message}`);
      }
    });
  }

  stop(): void {
    this.ac.abort();
  }
}
