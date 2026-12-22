/**
 * Watcher: poll Stellar RPC getEvents for CaseManager ("case","selected")
 * events, record membership, and (in run.ts) post the bond.
 *
 * IF-2 event shape: topics ("case","selected"), data_format vec →
 * (case_id: u64, members: Vec<Address>, committee_root: BytesN<32>).
 * Positions are persisted in the keystore (start_ledger), so restarts
 * resume from the last processed ledger. Re-emitted "selected" events
 * (bond-refuser replacement draws) are handled idempotently.
 */
import { Address, Keypair, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { submitContractCall } from './stellar.js';
import type { Keystore } from './keystore.js';
import { redact, keystoreSecrets } from './keystore.js';
import type { Hex } from './bytes.js';

/** Minimal structural view of rpc.Server's event surface (test-friendly). */
export interface EventFilterLike {
  type?: string;
  contractIds?: string[];
  topics?: string[][];
}

export interface GetEventsRequestLike {
  filters: EventFilterLike[];
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  limit?: number;
}

export interface WatchEvent {
  id: string;
  type: string;
  ledger: number;
  /** rpc.Server returns a Contract instance here; accept either shape. */
  contractId?: unknown;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export interface WatchPage {
  events: WatchEvent[];
  latestLedger: number;
  oldestLedger: number;
  cursor: string;
}

export interface EventsRpc {
  getEvents(request: GetEventsRequestLike): Promise<WatchPage>;
  /** rpc.Server's getLatestLedger returns { sequence, … }. */
  getLatestLedger(): Promise<{ sequence: number }>;
}

export interface SelectedCase {
  caseId: bigint;
  members: string[];
  committeeRoot: Hex;
  ledger: number;
  eventId: string;
}

export class WatcherError extends Error {}

/**
 * Decode one getEvents page into ("case","selected") payloads, keeping only
 * events from `contractId`. Malformed payloads throw (they indicate either
 * a wrong contract id or an IF-2 drift we must not silently ignore).
 */
export function decodeSelectedEvents(page: WatchPage, contractId: string): SelectedCase[] {
  const out: SelectedCase[] = [];
  for (const ev of page.events) {
    if (ev.type !== 'contract') continue;
    // rpc.Server 17.x parses the raw id into a Contract instance (toString()
    // gives the C… id); tests pass plain strings. Both normalize here.
    if (ev.contractId === undefined || String(ev.contractId) !== contractId) continue;
    const topics = ev.topic.map((t) => scValToNative(t));
    if (topics.length !== 2 || topics[0] !== 'case' || topics[1] !== 'selected') continue;
    const native = scValToNative(ev.value) as unknown[];
    if (!Array.isArray(native) || native.length !== 3) {
      throw new WatcherError(
        `event ${ev.id}: ("case","selected") data must be (case_id, members, committee_root), got ${native.length} fields`,
      );
    }
    const [caseId, members, root] = native;
    if (typeof caseId !== 'bigint') {
      throw new WatcherError(`event ${ev.id}: case_id is not u64`);
    }
    if (!Array.isArray(members) || members.some((m) => typeof m !== 'string')) {
      throw new WatcherError(`event ${ev.id}: members is not Vec<Address>`);
    }
    if (!(root instanceof Uint8Array) || root.length !== 32) {
      throw new WatcherError(`event ${ev.id}: committee_root is not BytesN<32>`);
    }
    out.push({
      caseId,
      members: members as string[],
      committeeRoot: '0x' + Buffer.from(root).toString('hex'),
      ledger: ev.ledger,
      eventId: ev.id,
    });
  }
  return out;
}

/** The topic filter for ("case","selected") contract events. */
export function selectedEventFilter(contractId: string): EventFilterLike {
  return {
    type: 'contract',
    contractIds: [contractId],
    topics: [[xdr.ScVal.scvSymbol('case').toXDR('base64'), xdr.ScVal.scvSymbol('selected').toXDR('base64')]],
  };
}

export interface PollResult {
  /** Selected cases where this operator is a member and has no bond yet. */
  toBond: bigint[];
  /** Newly recorded case ids (any membership). */
  seen: bigint[];
  latestLedger: number;
}

export interface WatcherDeps {
  events: EventsRpc;
  keystore: Keystore;
  /** This node's operator G… address. */
  operator: string;
  caseManagerId: string;
  /** Progress sink for logs (already safe to print: no secrets inside). */
  log?: (msg: string) => void;
  limit?: number;
}

/**
 * One poll cycle. Returns which cases need bonding; run.ts drives the
 * actual bond posting + judging loop.
 */
export async function pollOnce(deps: WatcherDeps): Promise<PollResult> {
  const { events, keystore } = deps;

  // First run: start from the current chain tip, not from history (events
  // are only retained for a few days anyway; cases opened earlier reach us
  // through the gateway API in later phases).
  const startLedger = keystore.startLedger;
  if (startLedger === undefined) {
    const { sequence: latestLedger } = await events.getLatestLedger();
    keystore.setStartLedger(latestLedger);
    await keystore.save();
    deps.log?.(`watcher: starting from ledger ${latestLedger}`);
    return { toBond: [], seen: [], latestLedger };
  }

  const page = await events.getEvents({
    filters: [selectedEventFilter(deps.caseManagerId)],
    startLedger,
    limit: deps.limit ?? 100,
  });

  const seen: bigint[] = [];
  const toBond: bigint[] = [];
  for (const sel of decodeSelectedEvents(page, deps.caseManagerId)) {
    const isMember = sel.members.includes(deps.operator);
    const { created, replaced, record } = await keystore.upsertSelected(
      sel.caseId,
      sel.members,
      sel.committeeRoot,
      deps.operator,
    );
    await keystore.save();
    seen.push(sel.caseId);
    if (created) {
      deps.log?.(
        `watcher: case ${sel.caseId} selected; ${isMember ? 'member' : 'not a member'} ` +
          `(committee size ${sel.members.length}, root ${sel.committeeRoot.slice(0, 10)}…)`,
      );
    } else if (replaced) {
      deps.log?.(
        `watcher: case ${sel.caseId} re-drawn (replacement); status ${record.status}`,
      );
    }
    if (isMember && record.status === 'selected' && !toBond.some((c) => c === sel.caseId)) {
      toBond.push(sel.caseId);
    }
  }

  // Advance the persisted position. Range queries are inclusive of the
  // start ledger, so events on `latestLedger` itself can repeat next poll —
  // upsertSelected is idempotent for exactly that reason.
  keystore.setStartLedger(page.latestLedger);
  await keystore.save();
  return { toBond, seen, latestLedger: page.latestLedger };
}

/**
 * Post the case bond with the operator account (bonds are public by
 * design). If the chain answers AlreadyBonded (error #9) the bond exists
 * and we treat the call as successful — this is what makes replacement
 * re-bonding and restart-time re-bonding safe.
 */
export async function postBond(deps: {
  server: Parameters<typeof submitContractCall>[0]['server'];
  networkPassphrase: string;
  caseManagerId: string;
  keypair: Keypair;
  caseId: bigint;
  log?: (msg: string) => void;
}): Promise<{ txHash: string | null }> {
  const { server, networkPassphrase, caseManagerId, keypair, caseId, log } = deps;
  try {
    const { txHash } = await submitContractCall({
      server,
      networkPassphrase,
      contractId: caseManagerId,
      fn: 'post_bond',
      args: [
        nativeToScVal(caseId, { type: 'u64' }),
        new Address(keypair.publicKey()).toScVal(),
      ],
      keypair,
    });
    return { txHash };
  } catch (e) {
    if (/#9\b|AlreadyBonded/.test((e as Error).message)) {
      log?.(`post_bond case ${caseId}: already bonded, continuing`);
      return { txHash: null };
    }
    throw e;
  }
}

/**
 * Continuous watch loop with exponential backoff on RPC errors. Errors are
 * scrubbed with redact() before logging — SDK error messages can echo
 * request payloads. `onCycle` runs after every successful poll (the caller
 * drives bonding/judging there; its errors back off like poll errors).
 */
export async function runWatchLoop(
  deps: WatcherDeps & { secrets?: string[] },
  opts: {
    pollMs: number;
    maxPollMs?: number;
    signal?: AbortSignal;
    onCycle?: () => Promise<void>;
  },
): Promise<void> {
  const secrets = deps.secrets ?? [];
  const maxPollMs = opts.maxPollMs ?? 5 * 60_000;
  const scrub = (e: Error): string =>
    redact(e.message, [...secrets, ...keystoreSecrets(deps.keystore.snapshot())]);
  let backoff = opts.pollMs;
  for (;;) {
    if (opts.signal?.aborted) return;
    try {
      await pollOnce(deps);
      if (opts.onCycle) await opts.onCycle();
      backoff = opts.pollMs;
      await new Promise<void>((r) => setTimeout(r, opts.pollMs));
    } catch (e) {
      deps.log?.(`watcher poll failed: ${scrub(e as Error)}`);
      // Retention errors mean our position is behind the RPC's oldest
      // ledger; jump to the tip and keep going.
      if (/oldest|retention|range/i.test((e as Error).message)) {
        try {
          const { sequence: latestLedger } = await deps.events.getLatestLedger();
          deps.keystore.setStartLedger(latestLedger);
          await deps.keystore.save();
          deps.log?.(`watcher: position out of retention, jumped to ${latestLedger}`);
        } catch {
          /* fall through to backoff */
        }
      }
      await new Promise<void>((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, maxPollMs);
    }
  }
}
